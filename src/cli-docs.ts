#!/usr/bin/env node

import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { translateDocs } from './translateDocs.js';

type CliArgs = {
    files: string[];
    localesConfig?: string;
    systemPromptFile?: string;
    model?: string;
};

function parseArgs(argv: string[]): CliArgs {
    const args: CliArgs = { files: [] };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const next = argv[i + 1];
        if (arg === '--locales-config' && next) {
            args.localesConfig = next;
            i++;
            continue;
        }
        if (arg === '--system-prompt-file' && next) {
            args.systemPromptFile = next;
            i++;
            continue;
        }
        if (arg === '--model' && next) {
            args.model = next;
            i++;
            continue;
        }
        // Accept all non-option args as files
        if (!arg.startsWith('--')) {
            args.files.push(arg);
            continue;
        }
    }
    return {
        files: args.files.filter(Boolean),
        localesConfig: args.localesConfig,
    };
}

function printUsage(): void {
    console.log(
        `\nUsage:\n  ktech-i18n-translate-docs <file1.mdx|glob> <file2.mdx|glob> --locales-config <path> [options]\n\nRequired:\n  <file.mdx|glob>         MDX file(s) or glob(s) to translate\n  --locales-config        JSON file with locale array (e.g. ["fr","de"])\n\nOptional:\n  --system-prompt-file    Path to system prompt text file (overrides OPENAI_SYSTEM_PROMPT_FILE)\n  --model                 OpenAI model to use (overrides OPENAI_MODEL, default: gpt-4o)\n\nEnvironment:\n  OPENAI_API_KEY\n  OPENAI_SYSTEM_PROMPT_FILE   Path to system prompt file (unless --system-prompt-file is passed)\n  OPENAI_MODEL                OpenAI model override (default: gpt-4o)\n`
    );
}

async function loadLocales(localesConfigPath: string): Promise<string[]> {
    const absolutePath = path.resolve(localesConfigPath);
    const content = await fs.readFile(absolutePath, 'utf-8');
    return JSON.parse(content);
}

async function main(): Promise<void> {
    const args = parseArgs(process.argv.slice(2));
    if (!args.files.length) {
        console.log('No files specified. Nothing to translate.');
        process.exit(0);
    }
    if (!args.localesConfig) {
        printUsage();
        process.exit(1);
    }
    const locales = await loadLocales(args.localesConfig);
    if (!Array.isArray(locales) || locales.length === 0) {
        console.error('Locales config must be a non-empty array of locale codes.');
        process.exit(1);
    }
    await translateDocs({
        files: args.files,
        locales,
        systemPromptFile: args.systemPromptFile,
        model: args.model,
    });
}

main().catch(error => {
    console.error('❌ Translation failed:', error);
    process.exit(1);
});
