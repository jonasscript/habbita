import { CommonModule } from '@angular/common';
import { Component, ElementRef, ViewChild, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { Router, RouterModule } from '@angular/router';
import { ButtonModule } from 'primeng/button';
import { CalendarModule } from 'primeng/calendar';
import { CardModule } from 'primeng/card';
import { CheckboxModule } from 'primeng/checkbox';
import { DropdownModule } from 'primeng/dropdown';
import { InputTextModule } from 'primeng/inputtext';
import { ToastModule } from 'primeng/toast';
import { MessageService } from 'primeng/api';
import { environment } from '../../../../environments/environment';

interface OwnerRecipient {
  id: string;
  fullName: string;
  unitNumber: string;
  email: string;
}

type DeliveryMode = 'BULK' | 'INDIVIDUAL' | 'SINGLE';

@Component({
  selector: 'app-announcement-form',
  standalone: true,
  styleUrl: './announcement-form.component.css',
  imports: [
    CommonModule, RouterModule, ReactiveFormsModule,
    ButtonModule, CalendarModule, CardModule, CheckboxModule,
    DropdownModule, InputTextModule, ToastModule,
  ],
  providers: [MessageService],
  templateUrl: './announcement-form.component.html',
})
export class AnnouncementFormComponent {
  @ViewChild('editor') editor?: ElementRef<HTMLDivElement>;

  owners = signal<OwnerRecipient[]>([]);
  saving = signal(false);
  loadingOwners = signal(false);
  selectedFiles = signal<File[]>([]);
  editorTouched = false;
  editorHtml = '';
  readonly attachmentAccept = [
    'application/pdf',
    'image/*',
    '.heic',
    '.heif',
    '.xls',
    '.xlsx',
    '.csv',
    '.doc',
    '.docx',
    '.ppt',
    '.pptx',
    '.txt',
    '.zip',
  ].join(',');

  form = this.fb.group({
    title: ['', Validators.required],
    type: ['INFO'],
    sendEmail: [true],
    deliveryMode: ['INDIVIDUAL' as DeliveryMode],
    singleOwnerId: [null as string | null],
    scheduledAt: [null as Date | null],
  });

  typeOptions = [
    { label: 'Información', value: 'INFO' },
    { label: 'Urgente', value: 'URGENT' },
    { label: 'Recordatorio', value: 'REMINDER' },
  ];

  fontOptions = [
    { label: 'Arial', value: 'Arial' },
    { label: 'Georgia', value: 'Georgia' },
    { label: 'Tahoma', value: 'Tahoma' },
    { label: 'Verdana', value: 'Verdana' },
    { label: 'Times', value: 'Times New Roman' },
  ];

  sizeOptions = [
    { label: 'Pequeña', value: '2' },
    { label: 'Normal', value: '3' },
    { label: 'Subtítulo', value: '4' },
    { label: 'Título', value: '5' },
  ];

  ownerOptions = () => this.owners().map(owner => ({
    label: `${owner.unitNumber} - ${owner.fullName} (${owner.email})`,
    value: owner.id,
  }));

  constructor(
    private fb: FormBuilder,
    private http: HttpClient,
    private router: Router,
    private msg: MessageService,
  ) {
    this.loadOwners();
  }

  get selectedDeliveryMode(): DeliveryMode {
    return this.form.controls.deliveryMode.value || 'INDIVIDUAL';
  }

  setDeliveryMode(mode: DeliveryMode) {
    this.form.controls.deliveryMode.setValue(mode);
    if (mode !== 'SINGLE') this.form.controls.singleOwnerId.setValue(null);
  }

  loadOwners() {
    this.loadingOwners.set(true);
    this.http.get<any>(`${environment.apiUrl}/announcements/owner-recipients`).subscribe({
      next: response => {
        this.owners.set(response.data || []);
        this.loadingOwners.set(false);
      },
      error: () => this.loadingOwners.set(false),
    });
  }

  focusEditor() {
    this.editor?.nativeElement.focus();
  }

  exec(command: string, value?: string) {
    this.focusEditor();
    document.execCommand(command, false, value);
    this.onEditorInput();
  }

  setFont(font: string) {
    this.exec('fontName', font);
  }

  setSize(size: string) {
    this.exec('fontSize', size);
  }

  setColor(color: string) {
    this.exec('foreColor', color);
  }

  setBackground(color: string) {
    this.exec('hiliteColor', color);
  }

  insertLink() {
    const url = window.prompt('URL del enlace');
    if (!url) return;
    this.exec('createLink', url);
  }

  onEditorInput() {
    this.editorTouched = true;
    this.editorHtml = this.editor?.nativeElement.innerHTML || '';
  }

  onFilesSelected(event: Event) {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files || []);
    const existing = this.selectedFiles();
    const next = [...existing];
    for (const file of files) {
      if (next.length >= 8) break;
      const duplicated = next.some(item => item.name === file.name && item.size === file.size);
      if (!duplicated) next.push(file);
    }
    this.selectedFiles.set(next);
    input.value = '';
  }

  removeFile(index: number) {
    this.selectedFiles.set(this.selectedFiles().filter((_, itemIndex) => itemIndex !== index));
  }

  fileSizeLabel(size: number): string {
    if (size >= 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(size / 1024))} KB`;
  }

  private plainText(html: string): string {
    return html.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim();
  }

  submit(sendNow = false) {
    this.onEditorInput();
    if (this.form.invalid || this.plainText(this.editorHtml).length < 3) {
      this.editorTouched = true;
      this.form.markAllAsTouched();
      return;
    }
    if (this.selectedDeliveryMode === 'SINGLE' && !this.form.controls.singleOwnerId.value) {
      this.msg.add({ severity: 'warn', summary: 'Selecciona propietario', detail: 'Elige el propietario destinatario.' });
      return;
    }

    this.saving.set(true);
    const value = this.form.value;
    const deliveryMode = value.deliveryMode || 'INDIVIDUAL';
    const isSingleOwner = deliveryMode === 'SINGLE';
    const scheduledAt = value.scheduledAt ? value.scheduledAt.toISOString() : '';
    const payload = new FormData();
    payload.append('title', value.title || '');
    payload.append('body', this.editorHtml);
    payload.append('type', value.type || 'INFO');
    payload.append('sendEmail', String(!!value.sendEmail || sendNow));
    payload.append('audience', 'OWNERS');
    payload.append('deliveryMode', deliveryMode);
    payload.append('singleOwnerId', isSingleOwner ? value.singleOwnerId || '' : '');
    payload.append('targetAll', String(!isSingleOwner));
    payload.append('scheduledAt', scheduledAt);
    for (const file of this.selectedFiles()) {
      payload.append('attachments', file, file.name);
    }

    this.http.post<any>(`${environment.apiUrl}/announcements`, payload).subscribe({
      next: response => {
        const announcementId = response.data?.id;
        if (sendNow && announcementId && !scheduledAt) {
          this.http.post<any>(`${environment.apiUrl}/announcements/${announcementId}/send`, {}).subscribe({
            next: sendResponse => {
              this.msg.add({ severity: 'success', summary: 'Comunicado enviado', detail: sendResponse.message });
              setTimeout(() => this.router.navigate(['/announcements']), 800);
            },
            error: e => {
              this.msg.add({ severity: 'error', summary: 'No se pudo enviar', detail: e.error?.message || 'El comunicado quedó guardado.' });
              this.saving.set(false);
            },
          });
          return;
        }

        this.msg.add({
          severity: 'success',
          summary: 'Comunicado creado',
          detail: scheduledAt ? 'Quedó programado para envío.' : 'Quedó guardado correctamente.',
        });
        setTimeout(() => this.router.navigate(['/announcements']), 800);
      },
      error: e => {
        this.msg.add({ severity: 'error', summary: 'Error', detail: e.error?.message || 'No se pudo guardar.' });
        this.saving.set(false);
      },
    });
  }
}
