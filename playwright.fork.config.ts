import { defineConfig } from '@playwright/test';
import base from './playwright.config';

export default defineConfig(base, {
  testMatch: ['**/context-control.spec.ts', '**/lead-tree.spec.ts', '**/central.spec.ts', '**/feature-requests.spec.ts', '**/schedules-panel.spec.ts', '**/project-hint.spec.ts', '**/loop-animations.spec.ts', '**/reply-images.spec.ts', '**/reply-labels.spec.ts', '**/background-card.spec.ts', '**/clear-limited.spec.ts', '**/texto-nao-se-perde.spec.ts'],
});
