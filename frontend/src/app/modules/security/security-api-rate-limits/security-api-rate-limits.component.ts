import { CommonModule } from '@angular/common';
import { Component, OnInit, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MessageService } from 'primeng/api';
import { ButtonModule } from 'primeng/button';
import { CheckboxModule } from 'primeng/checkbox';
import { DialogModule } from 'primeng/dialog';
import { DropdownModule } from 'primeng/dropdown';
import { InputNumberModule } from 'primeng/inputnumber';
import { InputTextModule } from 'primeng/inputtext';
import { TableModule } from 'primeng/table';
import { TagModule } from 'primeng/tag';
import { ToastModule } from 'primeng/toast';
import { TooltipModule } from 'primeng/tooltip';
import { HasPermissionDirective } from '../../../shared/directives/has-permission.directive';
import {
  ApiRateLimitBlock,
  ApiRateLimitEvent,
  ApiRateLimitRule,
  ApiRateLimitSettings,
  SecurityService,
} from '../../../shared/models/security.service';

type TagSeverity = 'success' | 'info' | 'secondary' | 'contrast' | 'warning' | 'danger' | undefined;

@Component({
  selector: 'app-security-api-rate-limits',
  standalone: true,
  imports: [
    CommonModule, FormsModule, ButtonModule, CheckboxModule, DialogModule,
    DropdownModule, InputNumberModule, InputTextModule, TableModule, TagModule,
    ToastModule, TooltipModule, HasPermissionDirective,
  ],
  providers: [MessageService],
  templateUrl: './security-api-rate-limits.component.html',
  styleUrl: './security-api-rate-limits.component.css',
})
export class SecurityApiRateLimitsComponent implements OnInit {
  private svc = inject(SecurityService);
  private msg = inject(MessageService);

  readonly ruleOptions = [
    { label: 'Todas', value: '' },
    { label: 'General', value: 'general' },
    { label: 'Auth', value: 'auth' },
    { label: 'Sensibles', value: 'sensitive' },
    { label: 'Uploads/OCR', value: 'upload' },
    { label: 'Manual', value: 'manual' },
  ];
  readonly blockRuleOptions: Array<{ label: string; value: ApiRateLimitRule }> = [
    { label: 'Toda la IP', value: 'manual' },
    { label: 'General', value: 'general' },
    { label: 'Auth', value: 'auth' },
    { label: 'Sensibles', value: 'sensitive' },
    { label: 'Uploads/OCR', value: 'upload' },
  ];

  settings: ApiRateLimitSettings | null = null;
  settingsForm: ApiRateLimitSettings = this.defaultSettings();
  blockForm = this.defaultBlockForm();
  blocks: ApiRateLimitBlock[] = [];
  events: ApiRateLimitEvent[] = [];
  selectedEvent: ApiRateLimitEvent | null = null;
  showSettingsDialog = false;
  showBlockDialog = false;
  showEventDialog = false;
  loadingBlocks = false;
  loadingEvents = false;
  savingSettings = false;
  savingBlock = false;
  totalEvents = 0;
  pageSize = 100;
  offset = 0;
  filters = {
    rule: '' as '' | ApiRateLimitRule,
    ip: '',
    path: '',
    dateFrom: '',
    dateTo: '',
  };

  ngOnInit() {
    this.loadAll();
  }

  loadAll() {
    this.loadSettings();
    this.loadBlocks();
    this.loadEvents(true);
  }

  loadSettings() {
    this.svc.getApiRateLimitSettings().subscribe({
      next: res => {
        this.settings = res.data;
        this.settingsForm = { ...res.data };
      },
      error: err => this.notifyError(err, 'No se cargó la configuración'),
    });
  }

  loadBlocks() {
    this.loadingBlocks = true;
    this.svc.getApiRateLimitBlocks({
      rule: this.filters.rule,
      ip: this.filters.ip.trim(),
      activeOnly: 'true',
    }).subscribe({
      next: res => {
        this.blocks = res.data;
        this.loadingBlocks = false;
      },
      error: err => {
        this.loadingBlocks = false;
        this.notifyError(err, 'No se cargaron bloqueos');
      },
    });
  }

  loadEvents(resetPage = false) {
    if (resetPage) this.offset = 0;
    this.loadingEvents = true;
    this.svc.getApiRateLimitEvents({
      rule: this.filters.rule,
      ip: this.filters.ip.trim(),
      path: this.filters.path.trim(),
      dateFrom: this.toApiDate(this.filters.dateFrom),
      dateTo: this.toApiDate(this.filters.dateTo),
      limit: this.pageSize,
      offset: this.offset,
    }).subscribe({
      next: res => {
        this.events = res.data.events;
        this.totalEvents = res.data.total;
        this.loadingEvents = false;
      },
      error: err => {
        this.loadingEvents = false;
        this.notifyError(err, 'No se cargaron eventos');
      },
    });
  }

  applyFilters() {
    this.loadBlocks();
    this.loadEvents(true);
  }

  clearFilters() {
    this.filters = { rule: '', ip: '', path: '', dateFrom: '', dateTo: '' };
    this.applyFilters();
  }

  nextPage() {
    if (this.offset + this.pageSize >= this.totalEvents) return;
    this.offset += this.pageSize;
    this.loadEvents();
  }

  prevPage() {
    this.offset = Math.max(0, this.offset - this.pageSize);
    this.loadEvents();
  }

  openSettings() {
    this.settingsForm = { ...(this.settings || this.defaultSettings()) };
    this.showSettingsDialog = true;
  }

  saveSettings() {
    this.savingSettings = true;
    this.svc.updateApiRateLimitSettings(this.settingsForm).subscribe({
      next: res => {
        this.settings = res.data;
        this.settingsForm = { ...res.data };
        this.savingSettings = false;
        this.showSettingsDialog = false;
        this.msg.add({ severity: 'success', summary: 'Configuración guardada' });
      },
      error: err => {
        this.savingSettings = false;
        this.notifyError(err, 'No se guardó la configuración');
      },
    });
  }

  resetSettings() {
    if (!confirm('Restablecer la política de rate limit a los valores por defecto?')) return;
    this.savingSettings = true;
    this.svc.resetApiRateLimitSettings().subscribe({
      next: res => {
        this.settings = res.data;
        this.settingsForm = { ...res.data };
        this.savingSettings = false;
        this.showSettingsDialog = false;
        this.msg.add({ severity: 'success', summary: 'Configuración restablecida' });
      },
      error: err => {
        this.savingSettings = false;
        this.notifyError(err, 'No se pudo restablecer');
      },
    });
  }

  openBlockDialog() {
    this.blockForm = this.defaultBlockForm();
    this.showBlockDialog = true;
  }

  createBlock() {
    if (!this.blockForm.ipAddress.trim()) return;
    this.savingBlock = true;
    this.svc.createApiRateLimitBlock({
      ipAddress: this.blockForm.ipAddress.trim(),
      rule: this.blockForm.rule,
      blockMinutes: this.blockForm.blockMinutes,
      reason: this.blockForm.reason.trim() || 'MANUAL_BLOCK',
    }).subscribe({
      next: () => {
        this.savingBlock = false;
        this.showBlockDialog = false;
        this.msg.add({ severity: 'success', summary: 'IP bloqueada' });
        this.loadBlocks();
      },
      error: err => {
        this.savingBlock = false;
        this.notifyError(err, 'No se pudo bloquear la IP');
      },
    });
  }

  resetBlock(block: ApiRateLimitBlock) {
    if (!confirm(`Desbloquear ${block.ipAddress} (${this.ruleLabel(block.rule)})?`)) return;
    this.svc.resetApiRateLimitBlock(block.id).subscribe({
      next: () => {
        this.msg.add({ severity: 'success', summary: 'Bloqueo restablecido' });
        this.loadBlocks();
      },
      error: err => this.notifyError(err, 'No se pudo desbloquear'),
    });
  }

  openEvent(event: ApiRateLimitEvent) {
    this.selectedEvent = event;
    this.showEventDialog = true;
  }

  deleteEvent(event: ApiRateLimitEvent) {
    if (!confirm(`Eliminar el evento de ${event.ipAddress}?`)) return;
    this.svc.deleteApiRateLimitEvent(event.id).subscribe({
      next: () => {
        this.msg.add({ severity: 'success', summary: 'Evento eliminado' });
        this.loadEvents();
      },
      error: err => this.notifyError(err, 'No se eliminó el evento'),
    });
  }

  ruleLabel(rule: ApiRateLimitRule): string {
    const labels: Record<ApiRateLimitRule, string> = {
      general: 'General',
      auth: 'Auth',
      sensitive: 'Sensibles',
      upload: 'Uploads/OCR',
      manual: 'Manual',
    };
    return labels[rule] || rule;
  }

  ruleSeverity(rule: ApiRateLimitRule): TagSeverity {
    if (rule === 'manual') return 'danger';
    if (rule === 'upload') return 'warning';
    if (rule === 'auth') return 'info';
    return 'secondary';
  }

  retryMinutes(seconds?: number | null): number {
    return Math.ceil(Number(seconds || 0) / 60);
  }

  get rangeLabel(): string {
    if (!this.totalEvents) return '0 de 0';
    const start = this.offset + 1;
    const end = Math.min(this.offset + this.pageSize, this.totalEvents);
    return `${start}-${end} de ${this.totalEvents}`;
  }

  private toApiDate(value: string): string | undefined {
    if (!value) return undefined;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }

  private defaultSettings(): ApiRateLimitSettings {
    return {
      enabled: true,
      windowMinutes: 15,
      generalMax: 300,
      authMax: 60,
      sensitiveMax: 60,
      uploadMax: 20,
      blockMinutes: 15,
      retentionDays: 30,
    };
  }

  private defaultBlockForm() {
    return {
      ipAddress: '',
      rule: 'manual' as ApiRateLimitRule,
      blockMinutes: this.settings?.blockMinutes || 15,
      reason: 'MANUAL_BLOCK',
    };
  }

  private notifyError(err: any, fallback: string) {
    this.msg.add({
      severity: 'error',
      summary: 'Error',
      detail: err.error?.message || fallback,
    });
  }
}
