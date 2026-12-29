import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// eslint-disable-next-line import/no-extraneous-dependencies -- This generator only runs during development and builds.
import { format, resolveConfig } from 'prettier';
import z from 'zod';

import { ConfigFileSchema } from '../bin/utils/config/parser.js';

const jsonSchema = z.toJSONSchema(ConfigFileSchema, { target: 'draft-07', io: 'input' });
const schemaPath = fileURLToPath(new URL('../schema.json', import.meta.url));
const formattedSchema = await format(JSON.stringify(jsonSchema, null, 4), {
    ...(await resolveConfig(schemaPath, { editorconfig: true })),
    filepath: schemaPath,
});

// Keep the temporary file on the same filesystem so parallel readers (on lefthook pre-commit) always see a complete schema.
const tempDir = await mkdtemp(fileURLToPath(new URL('../.schema-', import.meta.url)));
const tempPath = join(tempDir, 'schema.tmp');
try {
    await writeFile(tempPath, formattedSchema);
    await rename(tempPath, schemaPath);
} finally {
    await rm(tempDir, { recursive: true, force: true });
}
