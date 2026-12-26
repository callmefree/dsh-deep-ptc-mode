#!/usr/bin/env node
import { runCli } from '../lib/headless/cli.mjs';

process.exitCode = await runCli(process.argv.slice(2));
