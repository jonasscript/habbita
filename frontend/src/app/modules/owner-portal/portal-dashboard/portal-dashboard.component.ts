import { Component, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { ButtonModule } from 'primeng/button';
import { ToastModule } from 'primeng/toast';
import { MessageService } from 'primeng/api';
import { OwnerDashboard, OwnerPortalService } from '../owner-portal.service';
import { PortalUploadProofComponent } from '../portal-upload-proof/portal-upload-proof.component';

@Component({
  selector: 'app-portal-dashboard',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, RouterLinkActive, RouterOutlet, ButtonModule, ToastModule, PortalUploadProofComponent],
  providers: [MessageService],
  templateUrl: './portal-dashboard.component.html',
  styleUrl: './portal-dashboard.component.css',
})
export class PortalDashboardComponent implements OnInit {
  private portal = inject(OwnerPortalService);
  private router = inject(Router);
  dashboard: OwnerDashboard | null = null;
  loading = false;
  selectedOwnerId = '';
  error = '';
  navItems = [
    { label: 'Resumen', icon: 'pi-chart-line', route: 'resumen' },
    { label: 'Pagos', icon: 'pi-cloud-upload', route: 'pagos' },
    { label: 'Historial', icon: 'pi-list', route: 'historial' },
    { label: 'Perfil', icon: 'pi-user', route: 'perfil' },
  ];

  ngOnInit() { this.load(); }

  get owner() { return this.dashboard?.owner || this.portal.owner; }
  get basePath(): string {
    return this.router.url.startsWith('/portal') ? '/portal' : '/cliente';
  }
  get showInlineUpload(): boolean {
    return !!this.dashboard?.currentPayment && !this.router.url.endsWith('/pagos');
  }

  load(ownerId = this.selectedOwnerId) {
    this.loading = true;
    this.error = '';
    this.portal.loadDashboard(ownerId || undefined).subscribe({
      next: (dashboard) => {
        this.dashboard = dashboard;
        this.selectedOwnerId = dashboard.selectedOwnerId;
        this.loading = false;
      },
      error: (err) => {
        this.loading = false;
        this.error = err.error?.message || 'No se pudo cargar el portal de propietario.';
      },
    });
  }

  changeOwner(ownerId: string) {
    this.selectedOwnerId = ownerId;
    this.load(ownerId);
  }

  logout() { this.portal.logout(); }
}
