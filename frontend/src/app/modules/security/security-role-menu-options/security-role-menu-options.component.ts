import { CommonModule } from '@angular/common';
import { Component, inject, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { CheckboxModule } from 'primeng/checkbox';
import { ToastModule } from 'primeng/toast';
import { MessageService } from 'primeng/api';
import { AuthService } from '../../../core/services/auth.service';
import { AppMenuOption } from '../../../shared/models/models';
import { SecurityRole, SecurityService } from '../../../shared/models/security.service';
import { HasPermissionDirective } from '../../../shared/directives/has-permission.directive';

@Component({
  selector: 'app-security-role-menu-options',
  standalone: true,
  imports: [CommonModule, FormsModule, ButtonModule, CheckboxModule, ToastModule, HasPermissionDirective],
  providers: [MessageService],
  templateUrl: './security-role-menu-options.component.html',
  styleUrl: './security-role-menu-options.component.css',
})
export class SecurityRoleMenuOptionsComponent implements OnInit {
  private svc = inject(SecurityService);
  private msg = inject(MessageService);
  private auth = inject(AuthService);

  roles: SecurityRole[] = [];
  flatMenus: AppMenuOption[] = [];
  menuTree: AppMenuOption[] = [];
  selectedRole: SecurityRole | null = null;
  selected = new Set<string>();
  saving = false;

  ngOnInit() {
    this.svc.getRoles().subscribe(r => this.roles = r.data);
    this.svc.getMenuOptions().subscribe(r => {
      this.flatMenus = r.data;
      this.menuTree = this.buildTree(r.data);
    });
  }

  buildTree(items: AppMenuOption[]) {
    const map = new Map<string, AppMenuOption>();
    const roots: AppMenuOption[] = [];
    items.forEach(item => map.set(item.id, { ...item, children: [] }));
    items.forEach(item => {
      const node = map.get(item.id)!;
      if (item.parent_id && map.has(item.parent_id)) map.get(item.parent_id)!.children!.push(node);
      else roots.push(node);
    });
    return roots;
  }

  flatten(items: AppMenuOption[]): AppMenuOption[] {
    return items.flatMap(item => [item, ...this.flatten(item.children || [])]);
  }

  selectRole(role: SecurityRole) {
    this.selectedRole = role;
    this.selected.clear();
    this.svc.getRoleMenu(role.id).subscribe({
      next: r => this.flatten(r.data).forEach(menu => this.selected.add(menu.id)),
      error: err => this.msg.add({severity:'error', summary:'Error', detail:err.error?.message || 'No se pudo cargar'}),
    });
  }

  isSelected(id: string) { return this.selected.has(id); }

  get canEditAssignments(): boolean {
    return this.auth.hasPermission('role_menu_options.update');
  }

  toggle(menu: AppMenuOption) {
    if (!this.canEditAssignments || this.selectedRole?.code === 'ADMIN') return;
    const descendants = this.flatten([menu]).map(item => item.id);
    const add = !this.selected.has(menu.id);
    descendants.forEach(id => add ? this.selected.add(id) : this.selected.delete(id));
  }

  save() {
    if (!this.selectedRole || !this.canEditAssignments) return;
    this.saving = true;
    this.svc.updateRoleMenu(this.selectedRole.id, [...this.selected]).subscribe({
      next: () => {
        this.saving = false;
        this.auth.refreshProfile().subscribe();
        this.msg.add({severity:'success', summary:'Listo', detail:'Menú actualizado'});
      },
      error: err => { this.saving = false; this.msg.add({severity:'error', summary:'Error', detail:err.error?.message || 'No se pudo guardar'}); },
    });
  }
}
