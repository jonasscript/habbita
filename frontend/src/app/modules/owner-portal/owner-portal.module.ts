import { NgModule } from '@angular/core';
import { RouterModule } from '@angular/router';
import { OWNER_PORTAL_ROUTES } from './owner-portal.routes';
import { PortalDashboardComponent } from './portal-dashboard/portal-dashboard.component';
import { PortalHistoryComponent } from './portal-history/portal-history.component';
import { PortalLoginComponent } from './portal-login/portal-login.component';
import { PortalPaymentsComponent } from './portal-payments/portal-payments.component';
import { PortalProfileComponent } from './portal-profile/portal-profile.component';
import { PortalSummaryComponent } from './portal-summary/portal-summary.component';
import { PortalUploadProofComponent } from './portal-upload-proof/portal-upload-proof.component';

@NgModule({
  imports: [
    RouterModule.forChild(OWNER_PORTAL_ROUTES),
    PortalLoginComponent,
    PortalDashboardComponent,
    PortalSummaryComponent,
    PortalPaymentsComponent,
    PortalHistoryComponent,
    PortalProfileComponent,
    PortalUploadProofComponent,
  ],
  exports: [
    PortalDashboardComponent,
    PortalSummaryComponent,
    PortalPaymentsComponent,
    PortalHistoryComponent,
    PortalProfileComponent,
    PortalUploadProofComponent,
  ],
})
export class OwnerPortalModule {}
