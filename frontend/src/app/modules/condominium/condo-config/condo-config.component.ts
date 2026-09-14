import { Component, inject, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormBuilder, ReactiveFormsModule, Validators, FormsModule } from '@angular/forms';
import { RouterModule } from '@angular/router';
import { CardModule } from 'primeng/card';
import { InputTextModule } from 'primeng/inputtext';
import { InputNumberModule } from 'primeng/inputnumber';
import { SelectButtonModule } from 'primeng/selectbutton';
import { ToggleButtonModule } from 'primeng/togglebutton';
import { DividerModule } from 'primeng/divider';
import { ButtonModule } from 'primeng/button';
import { ToastModule } from 'primeng/toast';
import { TagModule } from 'primeng/tag';
import { ConfirmDialogModule } from 'primeng/confirmdialog';
import { MessageService, ConfirmationService } from 'primeng/api';
import { CondominiumService } from '../../../shared/models/condominium.service';
import { DEFAULT_CONDO_TERMINOLOGY } from '../../../shared/models/condo-terminology';
import { HasPermissionDirective } from '../../../shared/directives/has-permission.directive';

@Component({
  selector: 'app-condo-config',
  standalone: true,
  imports: [
    CommonModule, ReactiveFormsModule, FormsModule, RouterModule, CardModule, InputTextModule,
    InputNumberModule, SelectButtonModule, ToggleButtonModule,
    DividerModule, ButtonModule, ToastModule, TagModule, ConfirmDialogModule, HasPermissionDirective,
  ],
  providers: [MessageService, ConfirmationService],
  templateUrl: './condo-config.component.html',
  styleUrl: './condo-config.component.css',
})
export class CondoConfigComponent implements OnInit {
  private svc  = inject(CondominiumService);
  private fb   = inject(FormBuilder);
  private msg  = inject(MessageService);
  private conf = inject(ConfirmationService);

  saving = false;
  uploadingLogo = false;
  logoPreviewUrl = '';
  billingModeOptions = [
    { label: 'Gastos y porcentaje', value: 'EXPENSE_PERCENTAGE' },
    { label: 'Cuota fija', value: 'FIXED_FEE' },
  ];
  terminologyPresets = [
    { label: 'Condominio', value: 'CONDO', moduleLabel: 'Condominio', unitLabel: 'Departamento', unitLabelShort: 'Depto.', unitPlaceholder: 'Ej: 101, A-3' },
    { label: 'Ciudadela', value: 'CITADEL', moduleLabel: 'Ciudadela', unitLabel: 'Villa', unitLabelShort: 'Villa', unitPlaceholder: 'Ej: Mz 3 Villa 8' },
    { label: 'Oficinas', value: 'OFFICES', moduleLabel: 'Oficinas', unitLabel: 'Oficina', unitLabelShort: 'Of.', unitPlaceholder: 'Ej: Torre A Of. 401' },
    { label: 'Locales', value: 'RETAIL', moduleLabel: 'Centro comercial', unitLabel: 'Local', unitLabelShort: 'Local', unitPlaceholder: 'Ej: Local 5' },
    { label: 'Personalizado', value: 'CUSTOM', moduleLabel: '', unitLabel: '', unitLabelShort: '', unitPlaceholder: '' },
  ];

  // ── General config form ──────────────────────────────────────
  form = this.fb.group({
    name:             ['', Validators.required],
    legalName:        [''],
    adminEmail:       ['', [Validators.required, Validators.email]],
    operationStartDate: [''],
    terminologyPreset: ['CONDO'],
    moduleLabel:      ['Condominio', Validators.required],
    unitLabel:        [DEFAULT_CONDO_TERMINOLOGY.unitLabel, Validators.required],
    unitLabelShort:   [DEFAULT_CONDO_TERMINOLOGY.unitLabelShort, Validators.required],
    unitPlaceholder:  [DEFAULT_CONDO_TERMINOLOGY.unitPlaceholder, Validators.required],
    billingMode:      ['EXPENSE_PERCENTAGE', Validators.required],
    defaultFixedFee:  [0, Validators.min(0)],
    fixedMaintenance: [0, Validators.min(0)],
    fixedSecurity:    [0, Validators.min(0)],
    fixedCleaning:    [0, Validators.min(0)],
    fixedOther:       [0, Validators.min(0)],
    moraEnabled:      [true],
    moraRate:         [0.02, [Validators.min(0), Validators.max(1)]],
    moraGraceDays:    [5,    [Validators.min(0), Validators.max(90)]],
  });

  ngOnInit() {
    this.svc.getConfig().subscribe({
      next: (cfg) => {
        if (!cfg) return;
        this.form.patchValue({
          name:             cfg.name,
          legalName:        cfg.legal_name || '',
          adminEmail:       cfg.admin_email,
          operationStartDate: cfg.operation_start_date ? String(cfg.operation_start_date).slice(0, 10) : '',
          terminologyPreset: this.matchTerminologyPreset(cfg),
          moduleLabel:      cfg.module_label || 'Condominio',
          unitLabel:        cfg.unit_label || DEFAULT_CONDO_TERMINOLOGY.unitLabel,
          unitLabelShort:   cfg.unit_label_short || DEFAULT_CONDO_TERMINOLOGY.unitLabelShort,
          unitPlaceholder:  cfg.unit_placeholder || DEFAULT_CONDO_TERMINOLOGY.unitPlaceholder,
          billingMode:      cfg.billing_mode || 'EXPENSE_PERCENTAGE',
          defaultFixedFee:  cfg.default_fixed_fee || 0,
          fixedMaintenance: cfg.fixed_maintenance,
          fixedSecurity:    cfg.fixed_security,
          fixedCleaning:    cfg.fixed_cleaning,
          fixedOther:       cfg.fixed_other,
          moraEnabled:      cfg.mora_enabled,
          moraRate:         cfg.mora_rate,
          moraGraceDays:    cfg.mora_grace_days,
        });
        this.logoPreviewUrl = cfg.logo_url || '';
      },
    });
  }

  applyTerminologyPreset(value: string | null) {
    const preset = this.terminologyPresets.find(p => p.value === value);
    if (!preset || preset.value === 'CUSTOM') return;
    this.form.patchValue({
      moduleLabel: preset.moduleLabel,
      unitLabel: preset.unitLabel,
      unitLabelShort: preset.unitLabelShort,
      unitPlaceholder: preset.unitPlaceholder,
    });
  }

  private matchTerminologyPreset(cfg: any): string {
    const found = this.terminologyPresets.find(p => p.value !== 'CUSTOM' &&
      p.moduleLabel === (cfg.module_label || 'Condominio') &&
      p.unitLabel === (cfg.unit_label || DEFAULT_CONDO_TERMINOLOGY.unitLabel) &&
      p.unitLabelShort === (cfg.unit_label_short || DEFAULT_CONDO_TERMINOLOGY.unitLabelShort) &&
      p.unitPlaceholder === (cfg.unit_placeholder || DEFAULT_CONDO_TERMINOLOGY.unitPlaceholder));
    return found?.value || 'CUSTOM';
  }

  save() {
    if (this.form.invalid) return;
    this.saving = true;
    this.svc.saveConfig(this.form.value as any).subscribe({
      next: (cfg) => {
        this.logoPreviewUrl = cfg.logo_url || this.logoPreviewUrl;
        window.dispatchEvent(new CustomEvent('condo-config-updated'));
        this.msg.add({ severity: 'success', summary: 'Configuración guardada' });
        this.saving = false;
      },
      error: (err) => {
        this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message });
        this.saving = false;
      },
    });
  }

  onLogoSelected(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;

    if (!['image/png', 'image/jpeg'].includes(file.type)) {
      this.msg.add({ severity: 'warn', summary: 'Formato no válido', detail: 'Sube un logo PNG o JPG.' });
      return;
    }

    this.uploadingLogo = true;
    this.svc.uploadConfigLogo(file).subscribe({
      next: (cfg) => {
        this.logoPreviewUrl = cfg.logo_url || '';
        window.dispatchEvent(new CustomEvent('condo-config-updated'));
        this.msg.add({ severity: 'success', summary: 'Logo actualizado' });
        this.uploadingLogo = false;
      },
      error: (err) => {
        this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message || 'No se pudo subir el logo.' });
        this.uploadingLogo = false;
      },
    });
  }
}
