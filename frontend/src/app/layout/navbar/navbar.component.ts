import { Component, OnDestroy, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ButtonModule } from 'primeng/button';
import { MenuModule } from 'primeng/menu';
import { AuthService } from '../../core/services/auth.service';
import { CondominiumService } from '../../shared/models/condominium.service';

@Component({
  selector: 'app-navbar',
  standalone: true,
  imports: [CommonModule, ButtonModule, MenuModule],
  template: `
    <header class="navbar">
      <div class="navbar-left">
        @if (condoLogoUrl) {
          <img class="brand-logo" [src]="condoLogoUrl" [alt]="condoName || 'Logo de ciudadela'" />
        }
      </div>
      <div class="navbar-right">
        <span class="user-name">{{ auth.currentUser?.email }}</span>
        <p-button
          icon="pi pi-sign-out"
          [rounded]="true"
          [text]="true"
          severity="danger"
          (onClick)="auth.logout()"
          pTooltip="Cerrar sesión"
        />
      </div>
    </header>
  `,
  styles: [`
    .navbar { height: 56px; background: white; border-bottom: 1px solid #e5e7eb; display: flex; align-items: center; justify-content: space-between; padding: 0 1.5rem; box-shadow: 0 1px 3px rgba(0,0,0,.05); }
    .navbar-left { display: flex; align-items: center; min-width: 0; }
    .brand-logo { display: block; width: auto; height: 30px; max-width: min(220px, 42vw); object-fit: contain; }
    .navbar-right { display: flex; align-items: center; gap: .75rem; }
    .user-name { font-size: .85rem; color: #6b7280; }
  `],
})
export class NavbarComponent implements OnInit, OnDestroy {
  auth = inject(AuthService);
  private condoSvc = inject(CondominiumService);

  condoLogoUrl = '';
  condoName = '';
  private readonly configUpdatedHandler = () => this.loadBranding();

  ngOnInit() {
    this.loadBranding();
    window.addEventListener('condo-config-updated', this.configUpdatedHandler);
  }

  ngOnDestroy() {
    window.removeEventListener('condo-config-updated', this.configUpdatedHandler);
  }

  private loadBranding() {
    this.condoSvc.getConfig().subscribe({
      next: (cfg) => {
        this.condoLogoUrl = cfg?.logo_url || '';
        this.condoName = cfg?.name || '';
      },
      error: () => {
        this.condoLogoUrl = '';
        this.condoName = '';
      },
    });
  }
}
