// Input from the headless operator (Big Fat Fish): a user-role supplement that releases the
// step gate like the user's own chat and can be quoted on the task card, without being the
// user's own chat: it never retires waiting cards and never demotes a confirmed task card.
//
// Kept in its own file so live updates can link new names against older modules.

import { isValidInteraction } from './sources.mjs';

export const HEADLESS_SOURCE = 'deep-ptc-headless';

export const isHeadlessInput = message => message?.source?.kind === HEADLESS_SOURCE;

/** An interaction or headless supplement: what may release the step gate while a card waits. */
export const isAdmittedInput = message => isValidInteraction(message) || isHeadlessInput(message);
