import { Directive, Input, OnDestroy, TemplateRef, ViewContainerRef, inject } from '@angular/core';
import { Subscription } from 'rxjs';
import { AuthService } from '../../core/services/auth.service';

@Directive({
  selector: '[appCan]',
  standalone: true,
})
export class HasPermissionDirective implements OnDestroy {
  private templateRef = inject(TemplateRef<unknown>);
  private viewContainer = inject(ViewContainerRef);
  private auth = inject(AuthService);
  private sub: Subscription;
  private hasView = false;
  private permission: string | string[] | null | undefined;

  constructor() {
    this.sub = this.auth.currentUser$.subscribe(() => this.updateView());
  }

  @Input()
  set appCan(permission: string | string[] | null | undefined) {
    this.permission = permission;
    this.updateView();
  }

  ngOnDestroy() {
    this.sub.unsubscribe();
  }

  private updateView() {
    const allowed = Array.isArray(this.permission)
      ? this.permission.some(key => this.auth.hasPermission(key))
      : !!this.permission && this.auth.hasPermission(this.permission);

    if (allowed && !this.hasView) {
      this.viewContainer.createEmbeddedView(this.templateRef);
      this.hasView = true;
    } else if (!allowed && this.hasView) {
      this.viewContainer.clear();
      this.hasView = false;
    }
  }
}
