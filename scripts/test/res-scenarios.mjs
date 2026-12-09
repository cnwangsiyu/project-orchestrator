#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import { runResSuites } from '../res/test/run.mjs';
runResSuites();
