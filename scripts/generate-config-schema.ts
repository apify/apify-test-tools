import { writeFile } from 'node:fs/promises';

import z from 'zod';

import { ConfigFileSchema } from '../bin/utils/config/parser.js';

const jsonSchema = z.toJSONSchema(ConfigFileSchema, { target: 'draft-07', io: 'input' });
await writeFile(new URL('../schema.json', import.meta.url), JSON.stringify(jsonSchema, null, 4));
