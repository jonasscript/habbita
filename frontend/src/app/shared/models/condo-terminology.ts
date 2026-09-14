import { CondoConfig } from './models';

export interface CondoTerminology {
  moduleLabel: string;
  unitLabel: string;
  unitLabelShort: string;
  unitPlaceholder: string;
}

export const DEFAULT_CONDO_TERMINOLOGY: CondoTerminology = {
  moduleLabel: 'Condominio',
  unitLabel: 'Unidad',
  unitLabelShort: 'Unid.',
  unitPlaceholder: 'Ej: 101, A-3',
};

export function terminologyFromConfig(
  config?: Partial<CondoConfig> | null,
  unitLabelOverride?: string | null,
): CondoTerminology {
  const customUnitLabel = unitLabelOverride?.trim();
  return {
    moduleLabel: config?.module_label || DEFAULT_CONDO_TERMINOLOGY.moduleLabel,
    unitLabel: customUnitLabel || config?.unit_label || DEFAULT_CONDO_TERMINOLOGY.unitLabel,
    unitLabelShort: customUnitLabel || config?.unit_label_short || DEFAULT_CONDO_TERMINOLOGY.unitLabelShort,
    unitPlaceholder: config?.unit_placeholder || DEFAULT_CONDO_TERMINOLOGY.unitPlaceholder,
  };
}

export function unitDisplay(
  value?: string | number | null,
  config?: Partial<CondoConfig> | null,
  short = true,
  unitLabelOverride?: string | null,
): string {
  const term = terminologyFromConfig(config, unitLabelOverride);
  const label = short ? term.unitLabelShort : term.unitLabel;
  return `${label} ${value || '—'}`;
}
