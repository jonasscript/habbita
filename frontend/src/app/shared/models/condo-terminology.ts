import { CondoConfig } from './models';

export interface CondoTerminology {
  moduleLabel: string;
  unitLabel: string;
  unitLabelShort: string;
  unitPlaceholder: string;
}

export const DEFAULT_CONDO_TERMINOLOGY: CondoTerminology = {
  moduleLabel: 'Condominio',
  unitLabel: 'Departamento',
  unitLabelShort: 'Depto.',
  unitPlaceholder: 'Ej: 101, A-3',
};

export function terminologyFromConfig(config?: Partial<CondoConfig> | null): CondoTerminology {
  return {
    moduleLabel: config?.module_label || DEFAULT_CONDO_TERMINOLOGY.moduleLabel,
    unitLabel: config?.unit_label || DEFAULT_CONDO_TERMINOLOGY.unitLabel,
    unitLabelShort: config?.unit_label_short || DEFAULT_CONDO_TERMINOLOGY.unitLabelShort,
    unitPlaceholder: config?.unit_placeholder || DEFAULT_CONDO_TERMINOLOGY.unitPlaceholder,
  };
}

export function unitDisplay(value?: string | number | null, config?: Partial<CondoConfig> | null, short = true): string {
  const term = terminologyFromConfig(config);
  const label = short ? term.unitLabelShort : term.unitLabel;
  return `${label} ${value || '—'}`;
}
