import { CommonModule } from '@angular/common';
import { Component, OnInit, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { DialogModule } from 'primeng/dialog';
import { DropdownModule } from 'primeng/dropdown';
import { InputNumberModule } from 'primeng/inputnumber';
import { InputTextModule } from 'primeng/inputtext';
import { TableModule } from 'primeng/table';
import { TagModule } from 'primeng/tag';
import { ToastModule } from 'primeng/toast';
import { TooltipModule } from 'primeng/tooltip';
import { MessageService } from 'primeng/api';
import {
  LoginAttempt,
  LoginLockout,
  LoginSecuritySettings,
  SecurityService,
} from '../../../shared/models/security.service';
import { HasPermissionDirective } from '../../../shared/directives/has-permission.directive';

type TagSeverity = 'success' | 'info' | 'secondary' | 'contrast' | 'warning' | 'danger' | undefined;

@Component({
  selector: 'app-security-login-attempts',
  standalone: true,
  imports: [
    CommonModule, FormsModule, ButtonModule, DialogModule, DropdownModule,
    InputNumberModule, InputTextModule, TableModule, TagModule, ToastModule,
    TooltipModule, HasPermissionDirective,
  ],
  providers: [MessageService],
  templateUrl: './security-login-attempts.component.html',
  styleUrl: './security-login-attempts.component.css',
})
export class SecurityLoginAttemptsComponent implements OnInit {
  private svc = inject(SecurityService);
  private msg = inject(MessageService);

  readonly scopeOptions = [
    { label: 'Todos', value: '' },
    { label: 'Administración', value: 'admin' },
    { label: 'Portal propietarios', value: 'owner' },
  ];
  readonly successOptions = [
    { label: 'Todos', value: 'all' },
    { label: 'Exitosos', value: 'true' },
    { label: 'Fallidos', value: 'false' },
  ];

  attempts: LoginAttempt[] = [];
  lockouts: LoginLockout[] = [];
  settings: LoginSecuritySettings | null = null;
  settingsForm: LoginSecuritySettings = this.defaultSettings();
  selectedAttempt: LoginAttempt | null = null;
  showAttemptDialog = false;
  showSettingsDialog = false;
  loadingAttempts = false;
  loadingLockouts = false;
  savingSettings = false;
  totalAttempts = 0;
  pageSize = 100;
  offset = 0;
  filters = {
    scope: '' as '' | 'admin' | 'owner',
    email: '',
    ip: '',
    success: 'all' as 'all' | 'true' | 'false',
    dateFrom: '',
    dateTo: '',
  };

  ngOnInit() {
    this.loadAll();
  }

  loadAll() {
    this.loadSettings();
    this.loadLockouts();
    this.loadAttempts(true);
  }

  loadSettings() {
    this.svc.getLoginSecuritySettings().subscribe({
      next: res => {
        this.settings = res.data;
        this.settingsForm = { ...res.data };
      },
      error: err => this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message || 'No se cargó la configuración' }),
    });
  }

  loadLockouts() {
    this.loadingLockouts = true;
    this.svc.getLoginLockouts({
      scope: this.filters.scope,
      email: this.filters.email.trim(),
      ip: this.filters.ip.trim(),
      activeOnly: 'true',
    }).subscribe({
      next: res => { this.lockouts = res.data; this.loadingLockouts = false; },
      error: err => {
        this.loadingLockouts = false;
        this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message || 'No se cargaron bloqueos' });
      },
    });
  }

  loadAttempts(resetPage = false) {
    if (resetPage) this.offset = 0;
    this.loadingAttempts = true;
    this.svc.getLoginAttempts({
      scope: this.filters.scope,
      email: this.filters.email.trim(),
      ip: this.filters.ip.trim(),
      success: this.filters.success,
      dateFrom: this.toApiDate(this.filters.dateFrom),
      dateTo: this.toApiDate(this.filters.dateTo),
      limit: this.pageSize,
      offset: this.offset,
    }).subscribe({
      next: res => {
        this.attempts = res.data.attempts;
        this.totalAttempts = res.data.total;
        this.loadingAttempts = false;
      },
      error: err => {
        this.loadingAttempts = false;
        this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message || 'No se cargaron intentos' });
      },
    });
  }

  applyFilters() {
    this.loadLockouts();
    this.loadAttempts(true);
  }

  clearFilters() {
    this.filters = { scope: '', email: '', ip: '', success: 'all', dateFrom: '', dateTo: '' };
    this.applyFilters();
  }

  nextPage() {
    if (this.offset + this.pageSize >= this.totalAttempts) return;
    this.offset += this.pageSize;
    this.loadAttempts();
  }

  prevPage() {
    this.offset = Math.max(0, this.offset - this.pageSize);
    this.loadAttempts();
  }

  openSettings() {
    this.settingsForm = { ...(this.settings || this.defaultSettings()) };
    this.showSettingsDialog = true;
  }

  saveSettings() {
    this.savingSettings = true;
    this.svc.updateLoginSecuritySettings(this.settingsForm).subscribe({
      next: res => {
        this.settings = res.data;
        this.settingsForm = { ...res.data };
        this.savingSettings = false;
        this.showSettingsDialog = false;
        this.msg.add({ severity: 'success', summary: 'Configuración guardada' });
      },
      error: err => {
        this.savingSettings = false;
        this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message || 'No se guardó la configuración' });
      },
    });
  }

  resetSettings() {
    if (!confirm('Restablecer la política a 5 intentos, 15 minutos de ventana y 15 minutos de bloqueo?')) return;
    this.savingSettings = true;
    this.svc.resetLoginSecuritySettings().subscribe({
      next: res => {
        this.settings = res.data;
        this.settingsForm = { ...res.data };
        this.savingSettings = false;
        this.showSettingsDialog = false;
        this.msg.add({ severity: 'success', summary: 'Configuración restablecida' });
      },
      error: err => {
        this.savingSettings = false;
        this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message || 'No se pudo restablecer' });
      },
    });
  }

  openAttempt(attempt: LoginAttempt) {
    this.selectedAttempt = attempt;
    this.showAttemptDialog = true;
  }

  deleteAttempt(attempt: LoginAttempt) {
    if (!confirm(`Eliminar el intento de ${attempt.emailNormalized}?`)) return;
    this.svc.deleteLoginAttempt(attempt.id).subscribe({
      next: () => {
        this.msg.add({ severity: 'success', summary: 'Intento eliminado' });
        this.loadAttempts();
      },
      error: err => this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message || 'No se eliminó el intento' }),
    });
  }

  resetLockout(lockout: LoginLockout) {
    if (!confirm(`Desbloquear ${lockout.emailNormalized} para ${lockout.ipAddress}?`)) return;
    this.svc.resetLoginLockout(lockout.id).subscribe({
      next: () => {
        this.msg.add({ severity: 'success', summary: 'Bloqueo restablecido' });
        this.loadLockouts();
      },
      error: err => this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message || 'No se pudo desbloquear' }),
    });
  }

  scopeLabel(scope: 'admin' | 'owner'): string {
    return scope === 'admin' ? 'Administración' : 'Portal';
  }

  statusLabel(attempt: LoginAttempt): string {
    return attempt.success ? 'Exitoso' : 'Fallido';
  }

  statusSeverity(attempt: LoginAttempt): TagSeverity {
    return attempt.success ? 'success' : 'danger';
  }

  retryMinutes(lockout: LoginLockout): number {
    return Math.ceil(Number(lockout.retryAfterSeconds || 0) / 60);
  }

  get rangeLabel(): string {
    if (!this.totalAttempts) return '0 de 0';
    const start = this.offset + 1;
    const end = Math.min(this.offset + this.pageSize, this.totalAttempts);
    return `${start}-${end} de ${this.totalAttempts}`;
  }

  private toApiDate(value: string): string | undefined {
    if (!value) return undefined;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }

  private defaultSettings(): LoginSecuritySettings {
    return {
      maxFailedAttempts: 5,
      windowMinutes: 15,
      lockoutMinutes: 15,
      retentionDays: 30,
    };
  }
}
