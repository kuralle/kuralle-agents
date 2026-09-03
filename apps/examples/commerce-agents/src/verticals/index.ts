import type { VerticalDefinition } from '../demo/host.js';
import type { DemoModels } from '../demo/model.js';
import { buildEntertainmentVertical } from './entertainment/index.js';
import { buildRetailVertical } from './retail/index.js';
import { buildTelecomVertical } from './telecom/index.js';
import { buildTravelVertical } from './travel/index.js';

export const VERTICAL_NAMES = ['retail', 'travel', 'telecom', 'entertainment'] as const;
export type VerticalName = (typeof VERTICAL_NAMES)[number];

export function buildVertical(name: VerticalName, models: DemoModels): VerticalDefinition {
  switch (name) {
    case 'retail':
      return buildRetailVertical(models);
    case 'travel':
      return buildTravelVertical(models);
    case 'telecom':
      return buildTelecomVertical(models);
    case 'entertainment':
      return buildEntertainmentVertical(models);
  }
}
