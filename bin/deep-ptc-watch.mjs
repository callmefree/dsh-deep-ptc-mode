#!/usr/bin/env node
// Big Fat Fish patrol script: `deep-ptc-watch` = `deep-ptc-headless watch` with the watch defaults.
// It reads the pending-card event feed (long poll) but never decides: deciding is still an
// explicit deep-ptc-headless <confirm|answer|apply|...> call with --actor and audit.
import { runCli } from '../lib/headless/cli.mjs';

const argv = process.argv.slice(2);
if (argv[0] === 'watch') process.exitCode = await runCli(argv);
else process.exitCode = await runCli(['watch', ...argv]);
