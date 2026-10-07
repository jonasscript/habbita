import { CommonModule } from '@angular/common';
import { Component, EventEmitter, Input, OnChanges, Output, SimpleChanges, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { InputTextModule } from 'primeng/inputtext';
import { DropdownModule } from 'primeng/dropdown';
import { ProgressSpinnerModule } from 'primeng/progressspinner';
import { CondominiumService } from '../../models/condominium.service';
import { BillingDataPayload, BillingIdentificationType, BillingProfile, CondoOwner } from '../../models/models';

@Component({
  selector: 'app-billing-data-section',
  standalone: true,
  imports: [CommonModule, FormsModule, InputTextModule, DropdownModule, ProgressSpinnerModule],
  templateUrl: './billing-data-section.component.html',
  styleUrl: './billing-data-section.component.css',
})
export class BillingDataSectionComponent implements OnChanges {
  private readonly svc = inject(CondominiumService);

  @Input({ required: true }) ownerId = '';
  @Input() owner: Partial<CondoOwner> | null = null;
  @Output() dataChange = new EventEmitter<BillingDataPayload>();
  @Output() validChange = new EventEmitter<boolean>();

  loading = false;
  profile: BillingProfile | null = null;
  mode: 'OWNER' | 'OTHER' = 'OWNER';
  identificationType: BillingIdentificationType = 'CEDULA';
  identificationNumber = '';
  legalName = '';
  email = '';
  phone = '';
  address = '';

  readonly identificationOptions = [
    { label: 'Cédula', value: 'CEDULA' as BillingIdentificationType },
    { label: 'RUC', value: 'RUC' as BillingIdentificationType },
    { label: 'Pasaporte', value: 'PASSPORT' as BillingIdentificationType },
  ];

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['ownerId'] && this.ownerId) this.loadProfile();
  }

  get valid(): boolean {
    if (this.mode === 'OWNER') return true;
    return !!this.identificationType && !!this.identificationNumber.trim() &&
      !!this.legalName.trim() && (!this.email.trim() || this.isValidEmail(this.email));
  }

  get displayName(): string {
    return this.mode === 'OTHER' ? this.legalName : (this.owner?.fullName || this.legalName || 'Propietario');
  }

  private loadProfile(): void {
    this.loading = true;
    this.svc.getBillingProfile(this.ownerId).subscribe({
      next: profile => {
        this.profile = profile;
        this.mode = profile.mode || 'OWNER';
        this.identificationType = profile.identificationType || this.guessType(profile.identificationNumber || this.owner?.documentNumber);
        this.identificationNumber = profile.identificationNumber || this.owner?.documentNumber || '';
        this.legalName = profile.legalName || this.owner?.fullName || '';
        this.email = profile.email || this.owner?.email || '';
        this.phone = profile.phone || this.owner?.phone || '';
        this.address = profile.address || '';
        this.loading = false;
        this.emit();
      },
      error: () => {
        this.profile = null;
        this.mode = 'OWNER';
        this.identificationType = this.guessType(this.owner?.documentNumber);
        this.identificationNumber = this.owner?.documentNumber || '';
        this.legalName = this.owner?.fullName || '';
        this.email = this.owner?.email || '';
        this.phone = this.owner?.phone || '';
        this.address = '';
        this.loading = false;
        this.emit();
      },
    });
  }

  selectMode(mode: 'OWNER' | 'OTHER'): void {
    this.mode = mode;
    if (mode === 'OWNER') {
      this.identificationType = this.guessType(this.owner?.documentNumber || this.identificationNumber);
      this.identificationNumber = this.owner?.documentNumber || this.identificationNumber;
      this.legalName = this.owner?.fullName || this.legalName;
      this.email = this.owner?.email || this.email;
      this.phone = this.owner?.phone || this.phone;
    }
    this.emit();
  }

  emit(): void {
    const payload: BillingDataPayload = {
      mode: this.mode,
      identificationType: this.identificationType,
      identificationNumber: this.identificationNumber.trim() || null,
      legalName: this.legalName.trim() || null,
      email: this.email.trim() || null,
      phone: this.phone.trim() || null,
      address: this.address.trim() || null,
    };
    this.dataChange.emit(payload);
    this.validChange.emit(this.valid);
  }

  private guessType(value?: string | null): BillingIdentificationType {
    const normalized = String(value || '').trim();
    if (/^\d{13}$/.test(normalized)) return 'RUC';
    if (/^\d{10}$/.test(normalized)) return 'CEDULA';
    return 'PASSPORT';
  }

  private isValidEmail(value: string): boolean {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
  }
}
