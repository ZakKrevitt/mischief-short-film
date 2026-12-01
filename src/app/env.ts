/**
 * Loads .env into process.env. Import it first in every entry point: ES modules run
 * their imports before the importing file's own code, so config.ts would otherwise
 * read process.env before .env is loaded and quietly use the defaults.
 */
import { existsSync } from "node:fs";

if (existsSync(".env")) process.loadEnvFile(".env");
