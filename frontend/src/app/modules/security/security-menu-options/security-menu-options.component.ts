import { CommonModule } from '@angular/common';
import { Component, inject, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { CheckboxModule } from 'primeng/checkbox';
import { DialogModule } from 'primeng/dialog';
import { DropdownModule } from 'primeng/dropdown';
import { InputNumberModule } from 'primeng/inputnumber';
import { InputTextModule } from 'primeng/inputtext';
import { TableModule } from 'primeng/table';
import { TagModule } from 'primeng/tag';
import { ToastModule } from 'primeng/toast';
import { MessageService } from 'primeng/api';
import { AppMenuOption } from '../../../shared/models/models';
import { SecurityService } from '../../../shared/models/security.service';
import { HasPermissionDirective } from '../../../shared/directives/has-permission.directive';

@Component({
  selector: 'app-security-menu-options',
  standalone: true,
  imports: [CommonModule, FormsModule, TableModule, ButtonModule, DialogModule, DropdownModule, InputTextModule, InputNumberModule, CheckboxModule, TagModule, ToastModule, HasPermissionDirective],
  providers: [MessageService],
  templateUrl: './security-menu-options.component.html',
  styleUrl: './security-menu-options.component.css',
})
export class SecurityMenuOptionsComponent implements OnInit {
  private svc = inject(SecurityService);
  private msg = inject(MessageService);

  menus: AppMenuOption[] = [];
  loading = false;
  showDialog = false;
  editing: AppMenuOption | null = null;
  form = { name: '', label: '', path: '', icon: '', parentId: null as string | null, sortOrder: 0, isActive: true, isNavigation: true };

  ngOnInit() { this.load(); }

  get parentOptions() {
    return this.menus.filter(menu => menu.id !== this.editing?.id);
  }

  load() {
    this.loading = true;
    this.svc.getMenuOptions().subscribe({
      next: res => { this.menus = res.data; this.loading = false; },
      error: () => { this.loading = false; this.msg.add({severity:'error', summary:'Error', detail:'No se pudo cargar menú'}); },
    });
  }

  parentLabel(id?: string | null) {
    return id ? this.menus.find(menu => menu.id === id)?.label || '-' : '-';
  }

  openNew() {
    this.editing = null;
    this.form = { name: '', label: '', path: '', icon: 'pi-circle', parentId: null, sortOrder: 0, isActive: true, isNavigation: true };
    this.showDialog = true;
  }

  openEdit(menu: AppMenuOption) {
    this.editing = menu;
    this.form = {
      name: menu.name,
      label: menu.label,
      path: menu.path || '',
      icon: menu.icon || '',
      parentId: menu.parent_id || null,
      sortOrder: menu.sort_order,
      isActive: menu.is_active,
      isNavigation: menu.is_navigation,
    };
    this.showDialog = true;
  }

  save() {
    const payload = {
      name: this.form.name.trim(),
      label: this.form.label.trim(),
      path: this.form.path.trim() || null,
      icon: this.form.icon.trim() || null,
      parentId: this.form.parentId,
      sortOrder: this.form.sortOrder,
      isActive: this.form.isActive,
      isNavigation: this.form.isNavigation,
    };
    const req = this.editing ? this.svc.updateMenuOption(this.editing.id, payload) : this.svc.createMenuOption(payload);
    req.subscribe({
      next: () => { this.showDialog = false; this.load(); this.msg.add({severity:'success', summary:'Listo', detail:'Menú guardado'}); },
      error: err => this.msg.add({severity:'error', summary:'Error', detail:err.error?.message || 'No se pudo guardar'}),
    });
  }

  deleteMenu(menu: AppMenuOption) {
    if (!confirm(`Desactivar "${menu.label}"?`)) return;
    this.svc.deleteMenuOption(menu.id).subscribe({
      next: () => { this.load(); this.msg.add({severity:'success', summary:'Listo', detail:'Opción desactivada'}); },
      error: err => this.msg.add({severity:'error', summary:'Error', detail:err.error?.message || 'No se pudo desactivar'}),
    });
  }
}
