import { logger } from './logger.js';

// Share the CLI's configured stderr output without exposing level controls to commands.
export const commandLogger = {
    info: logger.info,
    warn: logger.warn,
    error: logger.error,
};

export type CommandLogger = typeof commandLogger;
