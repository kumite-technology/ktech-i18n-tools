import { OpenAI } from 'openai';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

export type SourceMessage = {
    defaultMessage: string;
    description?: string;
};

export type TranslatedMessage = {
    defaultMessage: string;
};

export type LocaleConfig = Record<string, { name: string } | string>;

export type TranslateCatalogOptions = {
    sourceFilePath: string;
    outputDir: string;
    locales: LocaleConfig;
    chunkSize?: number;
    systemPromptFile?: string;
    model?: string;
};

function normalizeEntry(value: TranslatedMessage | string): TranslatedMessage {
    if (typeof value === 'string') {
        return { defaultMessage: value };
    }

    return value;
}

async function readJson<T>(filePath: string): Promise<T> {
    const content = await fs.readFile(filePath, 'utf-8');
    return JSON.parse(content) as T;
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, `${JSON.stringify(value, null, 4)}\n`, 'utf-8');
}

function ensureEnv(name: string): string {
    const value = process.env[name];
    if (!value) {
        throw new Error(`${name} environment variable is not set.`);
    }
    return value;
}

const MAX_ATTEMPTS = 3;

function parseResponse(outputText: string): Record<string, unknown> {
    const cleaned = outputText
        .replace(/```json\s*([\s\S]*?)```/g, '$1')
        .replace(/```([\s\S]*?)```/g, '$1')
        .trim();

    const parsed = JSON.parse(cleaned) as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(parsed)) {
        normalized[key.trim()] = value;
    }

    return normalized;
}

function splitIntoChunks(
    entries: Record<string, SourceMessage>,
    chunkSize: number
): Record<string, SourceMessage>[] {
    const pairs = Object.entries(entries);
    const chunks: Record<string, SourceMessage>[] = [];

    for (let i = 0; i < pairs.length; i += chunkSize) {
        const chunk = Object.fromEntries(pairs.slice(i, i + chunkSize));
        chunks.push(chunk);
    }

    return chunks;
}

export async function translateCatalog(options: TranslateCatalogOptions): Promise<void> {
    const {
        sourceFilePath,
        outputDir,
        locales,
        chunkSize = 100,
        systemPromptFile = process.env.OPENAI_SYSTEM_PROMPT_FILE,
        model = process.env.OPENAI_MODEL ?? 'gpt-4o',
    } = options;

    const apiKey = ensureEnv('OPENAI_API_KEY');
    if (!systemPromptFile) {
        throw new Error(
            'A system prompt file is required. Pass --system-prompt-file or set OPENAI_SYSTEM_PROMPT_FILE.'
        );
    }

    const systemPrompt = await fs.readFile(path.resolve(systemPromptFile), 'utf-8');
    const openai = new OpenAI({ apiKey });
    const sourceAbsolutePath = path.resolve(sourceFilePath);
    const outputAbsoluteDir = path.resolve(outputDir);

    const sourceTranslations = await readJson<Record<string, SourceMessage>>(sourceAbsolutePath);
    let untranslatedCount = 0;

    for (const [languageCode, localeDef] of Object.entries(locales)) {
        const languageName = typeof localeDef === 'string' ? localeDef : localeDef.name;
        const outputFilePath = path.join(outputAbsoluteDir, `${languageCode}.json`);

        let rawOutputTranslations: Record<string, TranslatedMessage | string> = {};
        try {
            rawOutputTranslations =
                await readJson<Record<string, TranslatedMessage | string>>(outputFilePath);
        } catch {
            rawOutputTranslations = {};
        }

        const outputTranslations: Record<string, TranslatedMessage> = Object.fromEntries(
            Object.entries(rawOutputTranslations).map(([key, value]) => [
                key,
                normalizeEntry(value),
            ])
        );

        const removedKeys = Object.keys(outputTranslations).filter(key => !sourceTranslations[key]);
        for (const key of removedKeys) {
            delete outputTranslations[key];
        }

        const needToTranslate = Object.entries(sourceTranslations).reduce(
            (acc, [key, value]) => {
                if (!outputTranslations[key]) {
                    acc[key] = value;
                }
                return acc;
            },
            {} as Record<string, SourceMessage>
        );

        const translationChunks = splitIntoChunks(needToTranslate, chunkSize);

        if (translationChunks.length === 0) {
            console.log(`✅ No translations needed for ${languageName} (${languageCode}).`);
            if (removedKeys.length > 0) {
                await writeJson(outputFilePath, outputTranslations);
                console.log(
                    `🧹 Removed ${removedKeys.length} obsolete keys in ${languageCode}.json`
                );
            }
            continue;
        }

        console.log(`⌛️ Translating to ${languageName} (${languageCode})...`);

        for (let index = 0; index < translationChunks.length; index++) {
            const chunk = translationChunks[index]!;
            console.log(`  📚 Translating chunk ${index + 1}/${translationChunks.length}`);

            const translatedChunk = await translateChunk(chunk, languageName);

            // Keys that failed are left out of the output file, so the next run translates
            // them again. Writing the English source instead would hide them for good,
            // because only missing keys are translated.
            const skippedKeys = Object.keys(chunk).filter(key => !(key in translatedChunk));
            if (skippedKeys.length > 0) {
                console.warn(
                    `  ⚠️ ${skippedKeys.length} keys not translated, they will be retried on the next run: ${skippedKeys.join(', ')}`
                );
                untranslatedCount += skippedKeys.length;
            }

            for (const [key, translatedText] of Object.entries(translatedChunk)) {
                outputTranslations[key] = { defaultMessage: translatedText };
            }
        }

        await writeJson(outputFilePath, outputTranslations);
        console.log(`💾 Saved ${languageCode}.json to ${outputFilePath}`);
    }

    if (untranslatedCount > 0) {
        console.warn(
            `⚠️ ${untranslatedCount} keys were not translated. Run the translation again to retry them.`
        );
    }

    async function translateChunk(
        chunk: Record<string, SourceMessage>,
        languageName: string
    ): Promise<Record<string, string>> {
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            try {
                const openaiResponse = await openai.responses.create({
                    model,
                    instructions: systemPrompt,
                    input: `translate to ${languageName}:\n${JSON.stringify(chunk)}`,
                });

                return pickValidTranslations(chunk, parseResponse(openaiResponse.output_text));
            } catch (error) {
                console.error(
                    `  💥 Translation request failed or returned invalid JSON (attempt ${attempt}/${MAX_ATTEMPTS}).`,
                    error
                );
            }
        }

        return {};
    }
}

// Accepts only keys that were requested, with a non-empty string value. The model sometimes
// returns `{ "defaultMessage": "…" }` objects or extra keys, which would corrupt the locale file.
function pickValidTranslations(
    chunk: Record<string, SourceMessage>,
    translated: Record<string, unknown>
): Record<string, string> {
    const valid: Record<string, string> = {};

    for (const [key, value] of Object.entries(translated)) {
        if (key in chunk && typeof value === 'string' && value.trim() !== '') {
            valid[key] = value;
        }
    }

    return valid;
}
