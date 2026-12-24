'use client';

import { useSyncExternalStore } from 'react';
import { getBackendState, subscribeBackend } from './backendWake.mjs';

const initial = getBackendState();
const serverSnapshot = () => initial;

/** { phase, startedAt, version, savedData, savedAnswer, sampleAnswer }. Reload data when version changes. */
export const useBackend = () => useSyncExternalStore(subscribeBackend, getBackendState, serverSnapshot);
