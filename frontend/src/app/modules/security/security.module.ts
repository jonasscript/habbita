import { NgModule } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule } from '@angular/router';
import { SECURITY_ROUTES } from './security.routes';

@NgModule({
  imports: [
    CommonModule,
    RouterModule.forChild(SECURITY_ROUTES),
  ],
})
export class SecurityModule {}
