import { Component, ElementRef, Input, ViewChild, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { InputTextModule } from 'primeng/inputtext';
import { MessageService } from 'primeng/api';
import { OwnerDashboard, OwnerPortalService } from '../owner-portal.service';

@Component({
  selector: 'app-portal-upload-proof',
  standalone: true,
  imports: [CommonModule, FormsModule, ButtonModule, InputTextModule],
  templateUrl: './portal-upload-proof.component.html',
  styleUrl: './portal-upload-proof.component.css',
})
export class PortalUploadProofComponent {
  @Input({ required: true }) dashboard: OwnerDashboard | null = null;
  @ViewChild('fileInput') fileInput?: ElementRef<HTMLInputElement>;

  private portal = inject(OwnerPortalService);
  private msg = inject(MessageService);

  selectedFile: File | null = null;
  uploading = false;
  amount: number | null = null;
  paymentDate = new Date().toISOString().slice(0, 10);
  notes = '';

  get amountValue(): number {
    return Number(this.amount || 0);
  }

  selectFile(event: Event) {
    const input = event.target as HTMLInputElement;
    this.selectedFile = input.files?.[0] || null;
  }

  uploadProof() {
    const dashboard = this.dashboard;
    if (!dashboard?.currentPayment || !this.selectedFile || this.amountValue <= 0) return;
    this.uploading = true;
    this.portal.uploadProof(dashboard.currentPayment.id, {
      amount: this.amountValue,
      paymentDate: this.paymentDate,
      notes: this.notes || undefined,
      ownerId: dashboard.selectedOwnerId,
    }, this.selectedFile).subscribe({
      next: () => {
        this.selectedFile = null;
        this.amount = null;
        this.notes = '';
        if (this.fileInput?.nativeElement) this.fileInput.nativeElement.value = '';
        this.uploading = false;
        this.msg.add({
          severity: 'success',
          summary: 'Solicitud enviada',
          detail: 'La administración revisará el comprobante y confirmará el pago.',
        });
      },
      error: (err) => {
        this.uploading = false;
        this.msg.add({ severity: 'error', summary: 'No se pudo cargar', detail: err.error?.message || 'Intenta nuevamente' });
      },
    });
  }
}
