import { Component, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { InputTextModule } from 'primeng/inputtext';
import { MessageService } from 'primeng/api';
import { OwnerPortalService } from '../owner-portal.service';

@Component({
  selector: 'app-portal-profile',
  standalone: true,
  imports: [CommonModule, FormsModule, ButtonModule, InputTextModule],
  templateUrl: './portal-profile.component.html',
  styleUrl: './portal-profile.component.css',
})
export class PortalProfileComponent {
  private portal = inject(OwnerPortalService);
  private msg = inject(MessageService);
  dashboard$ = this.portal.dashboard$;
  currentPassword = '';
  newPassword = '';
  saving = false;

  changePassword() {
    if (!this.currentPassword || this.newPassword.length < 8) return;
    this.saving = true;
    this.portal.changePassword(this.currentPassword, this.newPassword).subscribe({
      next: () => {
        this.saving = false;
        this.currentPassword = '';
        this.newPassword = '';
        this.msg.add({ severity: 'success', summary: 'Contraseña actualizada' });
      },
      error: (err) => {
        this.saving = false;
        this.msg.add({ severity: 'error', summary: 'No se actualizó', detail: err.error?.message || 'Revisa los datos' });
      },
    });
  }
}
