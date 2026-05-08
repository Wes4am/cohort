/**
 * CohortBuilderComponent
 * ---------------------------------------------------------------------------
 * A single-file Angular 16+ standalone component for building MongoDB-style
 * cohort queries against a CRM lead schema.
 *
 * Drop this file anywhere in your Angular app. To use it:
 *
 *   In a route:
 *     import { CohortBuilderComponent } from './cohort-builder.component';
 *     { path: 'cohorts/new', component: CohortBuilderComponent }
 *
 *   Or in another standalone component's template:
 *     <app-cohort-builder></app-cohort-builder>
 *     // and add CohortBuilderComponent to that component's `imports: []`
 *
 * Backend hookup:
 *   The CohortApiService below has a `previewCount(query)` method that is
 *   currently stubbed. Replace its body with a real HttpClient call when
 *   the backend is ready. The component already debounces (500ms) and
 *   handles loading / error states.
 *
 *   Saving cohorts: the `onSave()` method emits via the `save` Output and
 *   also exposes the `{ name, description, query }` payload — wire that
 *   up to a POST endpoint or a parent component as needed.
 * ---------------------------------------------------------------------------
 */

import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  EventEmitter,
  Injectable,
  Input,
  OnDestroy,
  OnInit,
  Output,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Observable, Subject, Subscription, of, timer } from 'rxjs';
import { catchError, debounceTime, distinctUntilChanged, switchMap } from 'rxjs/operators';

/* ============================================================================
 * MODELS
 * ========================================================================== */

export type FieldType =
  | 'text'
  | 'number'
  | 'boolean'
  | 'multiselect'
  | 'multitext'
  | 'daterange'
  | 'exists';

export type MongoOp =
  | '$eq'
  | '$ne'
  | '$in'
  | '$nin'
  | '$regex'
  | '$gte'
  | '$lte'
  | '$exists'
  | '$all'
  | 'between';

export interface FilterFieldDef {
  key: string;
  label: string;
  type: FieldType;
  ops: MongoOp[];
  options?: string[]; // for multiselect
  hint?: string;
}

export interface FilterFieldGroup {
  group: string;
  fields: FilterFieldDef[];
}

export interface FilterRow {
  id: number;
  field: string;
  op: MongoOp;
  value: any;
}

export interface PreviewResult {
  count: number | null;
  loading: boolean;
  error: boolean;
}

export interface SavedCohort {
  name: string;
  description: string;
  query: any;
}

/* ============================================================================
 * FILTER CONFIG — single source of truth for all available fields
 * Add or remove fields here; no component changes needed.
 * ========================================================================== */

export const FILTER_FIELDS: FilterFieldGroup[] = [
  {
    group: 'Lead identity',
    fields: [
      { key: 'leadID', label: 'Lead ID', type: 'text', ops: ['$eq', '$ne'] },
      { key: 'sourceDataId', label: 'Source data ID', type: 'text', ops: ['$eq', '$ne'] },
      {
        key: 'contactType',
        label: 'Contact type',
        type: 'multiselect',
        ops: ['$in', '$nin'],
        options: ['Buyer', 'Seller', 'Tenant', 'Landlord', 'External Agent', 'Client'],
      },
      {
        key: 'contactMethod',
        label: 'Contact method',
        type: 'multiselect',
        ops: ['$in', '$nin'],
        options: ['WhatsApp', 'Email', 'Phone', 'Walk-in'],
      },
      {
        key: 'leadType',
        label: 'Lead type',
        type: 'multiselect',
        ops: ['$in', '$nin'],
        options: ['Hot', 'Warm', 'Cold'],
      },
      {
        key: 'category',
        label: 'Category',
        type: 'multiselect',
        ops: ['$in', '$nin'],
        options: ['property', 'general'],
      },
    ],
  },
  {
    group: 'Stage & status',
    fields: [
      {
        key: 'stage',
        label: 'Stage',
        type: 'multiselect',
        ops: ['$in', '$nin'],
        options: ['New', 'Contacted', 'Qualified', 'Negotiation', 'Closed-Won', 'Closed-Lost'],
      },
      {
        key: 'status',
        label: 'Status',
        type: 'multiselect',
        ops: ['$in', '$nin'],
        options: ['active', 'inactive', 'archived'],
      },
      { key: 'isAccepted', label: 'Is accepted', type: 'boolean', ops: ['$eq'] },
      { key: 'isContacted', label: 'Is contacted', type: 'boolean', ops: ['$eq'] },
      { key: 'isUrgent', label: 'Is urgent', type: 'boolean', ops: ['$eq'] },
      { key: 'isArchived', label: 'Is archived', type: 'boolean', ops: ['$eq'] },
      { key: 'closedBySystem', label: 'Closed by system', type: 'boolean', ops: ['$eq'] },
      { key: 'isReheated', label: 'Is reheated', type: 'boolean', ops: ['$eq'] },
    ],
  },
  {
    group: 'Agent & ownership',
    fields: [
      { key: 'agent', label: 'Agent ID', type: 'multitext', ops: ['$in', '$nin'] },
      { key: 'initialAgent', label: 'Initial agent ID', type: 'multitext', ops: ['$in', '$nin'] },
      { key: 'updatedBy', label: 'Updated by', type: 'text', ops: ['$eq', '$ne'] },
      { key: 'referredBy', label: 'Referred by', type: 'text', ops: ['$eq', '$ne'] },
    ],
  },
  {
    group: 'Location',
    fields: [
      { key: 'country', label: 'Country', type: 'text', ops: ['$eq', '$ne', '$regex'] },
      { key: 'city', label: 'City', type: 'text', ops: ['$eq', '$ne', '$regex'] },
      { key: 'state', label: 'State', type: 'text', ops: ['$eq', '$ne', '$regex'] },
      { key: 'location', label: 'Location', type: 'multitext', ops: ['$in', '$nin', '$regex'] },
      { key: 'subLocation', label: 'Sub-location', type: 'text', ops: ['$eq', '$regex'] },
      { key: 'community', label: 'Community', type: 'text', ops: ['$eq', '$regex'] },
    ],
  },
  {
    group: 'Property specs',
    fields: [
      {
        key: 'unitType',
        label: 'Unit type',
        type: 'multiselect',
        ops: ['$in', '$nin'],
        options: ['Apartment', 'Villa', 'Townhouse', 'Penthouse', 'Office', 'Retail'],
      },
      { key: 'bedrooms', label: 'Bedrooms', type: 'number', ops: ['$eq', '$gte', '$lte'] },
      { key: 'bathrooms', label: 'Bathrooms', type: 'number', ops: ['$eq', '$gte', '$lte'] },
      { key: 'minPrice', label: 'Min price', type: 'number', ops: ['$gte', '$lte', '$eq'] },
      { key: 'maxPrice', label: 'Max price', type: 'number', ops: ['$gte', '$lte', '$eq'] },
      { key: 'minArea', label: 'Min area', type: 'number', ops: ['$gte', '$lte', '$eq'] },
      { key: 'maxArea', label: 'Max area', type: 'number', ops: ['$gte', '$lte', '$eq'] },
    ],
  },
  {
    group: 'Source & campaign',
    fields: [
      { key: 'source', label: 'Source', type: 'text', ops: ['$eq', '$ne', '$regex'] },
      { key: 'sourceChannel', label: 'Source channel', type: 'text', ops: ['$eq', '$ne', '$regex'] },
      {
        key: 'inputSource',
        label: 'Input source',
        type: 'multiselect',
        ops: ['$in', '$nin'],
        options: ['cms', 'api', 'manual', 'import'],
      },
      { key: 'campaignName', label: 'Campaign name', type: 'text', ops: ['$eq', '$regex', '$ne'] },
      { key: 'trackingLink', label: 'Tracking link', type: 'text', ops: ['$eq', '$regex'] },
    ],
  },
  {
    group: 'Customer',
    fields: [
      { key: 'customer.name', label: 'Customer name', type: 'text', ops: ['$eq', '$regex'] },
      { key: 'customer.phone', label: 'Customer phone', type: 'text', ops: ['$eq', '$regex'] },
      {
        key: 'customerDetails.doNotDisturb',
        label: 'DND flag',
        type: 'boolean',
        ops: ['$eq'],
      },
      {
        key: 'customerDetails.dncrStatus',
        label: 'DNCR status',
        type: 'multiselect',
        ops: ['$in', '$nin'],
        options: ['active', 'inactive', 'none'],
      },
    ],
  },
  {
    group: 'Tags & lists',
    fields: [
      { key: 'tags', label: 'Tags', type: 'multitext', ops: ['$in', '$nin', '$all'] },
      { key: 'listings', label: 'Listing IDs', type: 'multitext', ops: ['$in', '$nin'] },
    ],
  },
  {
    group: 'Dates',
    fields: [
      { key: 'createdAt', label: 'Created at', type: 'daterange', ops: ['$gte', '$lte', 'between'] },
      { key: 'updatedAt', label: 'Updated at', type: 'daterange', ops: ['$gte', '$lte', 'between'] },
      {
        key: 'lastActivityAt',
        label: 'Last activity at',
        type: 'daterange',
        ops: ['$gte', '$lte', 'between'],
      },
      { key: 'followUpAt', label: 'Follow up at', type: 'daterange', ops: ['$gte', '$lte', 'between'] },
      { key: 'moveInDate', label: 'Move-in date', type: 'daterange', ops: ['$gte', '$lte', 'between'] },
    ],
  },
  {
    group: 'Existence checks',
    fields: [
      { key: 'parentId', label: 'Has parent ID', type: 'exists', ops: ['$exists'] },
      { key: 'campaignName', label: 'Has campaign', type: 'exists', ops: ['$exists'] },
      { key: 'agentAssignedAt', label: 'Has agent assigned', type: 'exists', ops: ['$exists'] },
      { key: 'rating', label: 'Has rating', type: 'exists', ops: ['$exists'] },
    ],
  },
];

export const OP_LABELS: Record<MongoOp, string> = {
  $eq: 'is',
  $ne: 'is not',
  $in: 'is one of',
  $nin: 'is none of',
  $regex: 'contains',
  $gte: '≥',
  $lte: '≤',
  $exists: '',
  $all: 'has all of',
  between: 'between',
};

/* ============================================================================
 * STUBBED API SERVICE
 * Replace previewCount() with a real HttpClient.post() call when ready.
 * ========================================================================== */

@Injectable({ providedIn: 'root' })
export class CohortApiService {
  /**
   * Returns an Observable that emits a fake count after 400ms.
   * TODO: replace with real backend call, e.g.:
   *   return this.http.post<{ count: number }>('/api/leads/count', { query })
   *     .pipe(map(r => r.count));
   */
  previewCount(query: any): Observable<number> {
    const filterCount = this.estimateFilterCount(query);
    const base = 12500;
    const factor = Math.max(0.05, 1 - filterCount * 0.18);
    const count = Math.round(base * factor + Math.random() * 200);
    return timer(400).pipe(switchMap(() => of(count)));
  }

  /**
   * Save a cohort. Stubbed — replace with HttpClient call to your backend.
   */
  saveCohort(payload: SavedCohort): Observable<{ id: string }> {
    console.log('[CohortApiService] saveCohort payload:', payload);
    return timer(300).pipe(switchMap(() => of({ id: 'stub-' + Date.now() })));
  }

  private estimateFilterCount(query: any): number {
    if (!query || Object.keys(query).length === 0) return 0;
    if (Array.isArray(query.$and)) return query.$and.length;
    return 1;
  }
}

/* ============================================================================
 * COMPONENT
 * ========================================================================== */

@Component({
  selector: 'app-cohort-builder',
  standalone: true,
  imports: [CommonModule, FormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="cb-shell">
      <!-- Header -->
      <div class="cb-header">
        <div class="cb-header-text">
          <input
            type="text"
            class="cb-name-input"
            [(ngModel)]="cohortName"
            placeholder="Untitled cohort"
            (ngModelChange)="markDirty()"
          />
          <input
            type="text"
            class="cb-desc-input"
            [(ngModel)]="cohortDescription"
            placeholder="Add description (optional)"
          />
        </div>
        <div class="cb-header-actions">
          <button class="cb-btn" (click)="copyQuery()" [disabled]="!hasFilters">
            <span class="cb-btn-icon">⧉</span>
            {{ copyLabel }}
          </button>
          <button class="cb-btn cb-btn-primary" (click)="onSave()" [disabled]="!cohortName">
            <span class="cb-btn-icon">↓</span>
            Save cohort
          </button>
        </div>
      </div>

      <!-- Preview count strip -->
      <div class="cb-preview-strip">
        <div class="cb-preview-left">
          <span class="cb-status-dot" [class.cb-status-loading]="preview.loading" [class.cb-status-error]="preview.error"></span>
          <div>
            <div class="cb-preview-label">Matching leads</div>
            <div class="cb-preview-count">
              <ng-container *ngIf="preview.count !== null && !preview.error; else countPlaceholder">
                {{ preview.count | number }}
              </ng-container>
              <ng-template #countPlaceholder>
                <span *ngIf="preview.error">—</span>
                <span *ngIf="!preview.error && preview.count === null">—</span>
              </ng-template>
            </div>
          </div>
        </div>
        <div class="cb-preview-meta">{{ previewMetaText }}</div>
      </div>

      <!-- Body: filters + JSON -->
      <div class="cb-body">
        <!-- Filters column -->
        <div class="cb-col-filters">
          <div class="cb-section-label">
            Filters
            <span class="cb-muted">· match all (AND)</span>
            <button
              *ngIf="activeFilters.length > 0"
              class="cb-link-btn"
              (click)="clearAll()"
            >
              Clear all
            </button>
          </div>

          <div class="cb-filter-list">
            <div *ngIf="activeFilters.length === 0" class="cb-empty">
              No filters yet. Click "Add filter" to start building your cohort.
            </div>

            <div *ngFor="let f of activeFilters; trackBy: trackById" class="cb-row">
              <!-- Field selector -->
              <select
                class="cb-input cb-field-select"
                [ngModel]="f.field"
                (ngModelChange)="changeField(f.id, $event)"
              >
                <optgroup *ngFor="let g of fieldGroups" [label]="g.group">
                  <option *ngFor="let fld of g.fields" [value]="fld.key">{{ fld.label }}</option>
                </optgroup>
              </select>

              <!-- Operator selector -->
              <select
                class="cb-input cb-op-select"
                [ngModel]="f.op"
                (ngModelChange)="updateOp(f.id, $event)"
              >
                <option *ngFor="let op of getFieldDef(f.field)?.ops" [value]="op">
                  {{ getOpLabel(op, f) }}
                </option>
              </select>

              <!-- Value input — switches by field type -->
              <ng-container [ngSwitch]="getFieldDef(f.field)?.type">
                <!-- text -->
                <input
                  *ngSwitchCase="'text'"
                  type="text"
                  class="cb-input"
                  [ngModel]="f.value"
                  (ngModelChange)="updateValue(f.id, $event)"
                  placeholder="Enter value..."
                />
                <!-- number -->
                <input
                  *ngSwitchCase="'number'"
                  type="number"
                  class="cb-input"
                  [ngModel]="f.value"
                  (ngModelChange)="updateValue(f.id, $event)"
                  placeholder="0"
                />
                <!-- boolean -->
                <select
                  *ngSwitchCase="'boolean'"
                  class="cb-input"
                  [ngModel]="f.value"
                  (ngModelChange)="updateValue(f.id, $event)"
                >
                  <option [ngValue]="true">true</option>
                  <option [ngValue]="false">false</option>
                </select>
                <!-- exists -->
                <select
                  *ngSwitchCase="'exists'"
                  class="cb-input"
                  [ngModel]="f.value"
                  (ngModelChange)="updateValue(f.id, $event)"
                >
                  <option [ngValue]="true">exists</option>
                  <option [ngValue]="false">does not exist</option>
                </select>
                <!-- multiselect (chips + dropdown) -->
                <div *ngSwitchCase="'multiselect'" class="cb-multi">
                  <span *ngFor="let v of f.value" class="cb-chip">
                    {{ v }}
                    <button class="cb-chip-x" (click)="removeChip(f.id, v)" aria-label="Remove">×</button>
                  </span>
                  <select
                    class="cb-multi-select"
                    [ngModel]="''"
                    (ngModelChange)="addChip(f.id, $event)"
                  >
                    <option value="">Add value...</option>
                    <option
                      *ngFor="let opt of getRemainingOptions(f)"
                      [value]="opt"
                    >{{ opt }}</option>
                  </select>
                </div>
                <!-- multitext (chips + free text) -->
                <div *ngSwitchCase="'multitext'" class="cb-multi">
                  <span *ngFor="let v of f.value" class="cb-chip">
                    {{ v }}
                    <button class="cb-chip-x" (click)="removeChip(f.id, v)" aria-label="Remove">×</button>
                  </span>
                  <input
                    type="text"
                    class="cb-multi-input"
                    placeholder="Type and press Enter..."
                    (keydown.enter)="addMultiText($event, f.id)"
                  />
                </div>
                <!-- daterange -->
                <ng-container *ngSwitchCase="'daterange'">
                  <div *ngIf="f.op === 'between'; else singleDate" class="cb-range-pair">
                    <input
                      type="date"
                      class="cb-input"
                      [ngModel]="f.value?.from"
                      (ngModelChange)="updateRange(f.id, 'from', $event)"
                    />
                    <input
                      type="date"
                      class="cb-input"
                      [ngModel]="f.value?.to"
                      (ngModelChange)="updateRange(f.id, 'to', $event)"
                    />
                  </div>
                  <ng-template #singleDate>
                    <input
                      type="date"
                      class="cb-input"
                      [ngModel]="f.value"
                      (ngModelChange)="updateValue(f.id, $event)"
                    />
                  </ng-template>
                </ng-container>
              </ng-container>

              <!-- Remove row -->
              <button class="cb-row-remove" (click)="removeFilter(f.id)" aria-label="Remove filter">×</button>
            </div>
          </div>

          <!-- Add filter button + picker -->
          <button class="cb-add-btn" (click)="toggleFieldPicker()">
            <span class="cb-add-icon">+</span>
            Add filter
          </button>

          <div *ngIf="pickerOpen" class="cb-picker">
            <input
              type="text"
              class="cb-input cb-picker-search"
              [(ngModel)]="pickerSearch"
              placeholder="Search fields..."
              (ngModelChange)="cdr.markForCheck()"
              autofocus
            />
            <div class="cb-picker-list">
              <ng-container *ngFor="let g of filteredFieldGroups">
                <div class="cb-picker-group-label">{{ g.group }}</div>
                <div
                  *ngFor="let fld of g.fields"
                  class="cb-picker-item"
                  (click)="selectField(fld.key)"
                >
                  <span>{{ fld.label }}</span>
                  <span class="cb-picker-type">{{ fld.type }}</span>
                </div>
              </ng-container>
              <div *ngIf="filteredFieldGroups.length === 0" class="cb-picker-empty">
                No fields match
              </div>
            </div>
          </div>
        </div>

        <!-- JSON column -->
        <div class="cb-col-json">
          <div class="cb-section-label">Generated query</div>
          <pre class="cb-json">{{ jsonText }}</pre>
        </div>
      </div>
    </div>
  `,
  styles: [
    `
      :host {
        --cb-fg: #1c1c1a;
        --cb-fg-2: #5f5e5a;
        --cb-fg-3: #8c8b86;
        --cb-bg: #ffffff;
        --cb-bg-2: #f7f6f1;
        --cb-bg-3: #f1efe8;
        --cb-border: rgba(0, 0, 0, 0.08);
        --cb-border-strong: rgba(0, 0, 0, 0.16);
        --cb-accent: #185fa5;
        --cb-accent-bg: #e6f1fb;
        --cb-success: #0f6e56;
        --cb-warning: #ba7517;
        --cb-danger: #a32d2d;
        --cb-radius: 8px;
        --cb-radius-lg: 12px;
        font-family:
          -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, sans-serif;
        font-size: 14px;
        color: var(--cb-fg);
        display: block;
      }

      .cb-shell {
        max-width: 1200px;
        margin: 0 auto;
        padding: 24px;
      }

      /* Header */
      .cb-header {
        display: flex;
        justify-content: space-between;
        align-items: flex-start;
        gap: 16px;
        margin-bottom: 16px;
      }
      .cb-header-text {
        flex: 1;
        min-width: 0;
      }
      .cb-name-input {
        font-size: 20px;
        font-weight: 500;
        border: none;
        background: transparent;
        padding: 4px 0;
        width: 100%;
        outline: none;
        border-bottom: 1px solid transparent;
        color: var(--cb-fg);
      }
      .cb-name-input:focus {
        border-bottom-color: var(--cb-border-strong);
      }
      .cb-desc-input {
        font-size: 13px;
        color: var(--cb-fg-2);
        border: none;
        background: transparent;
        padding: 2px 0;
        width: 100%;
        outline: none;
        margin-top: 2px;
      }
      .cb-header-actions {
        display: flex;
        gap: 8px;
        flex-shrink: 0;
      }

      /* Buttons */
      .cb-btn {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        height: 34px;
        padding: 0 14px;
        background: transparent;
        border: 1px solid var(--cb-border-strong);
        border-radius: var(--cb-radius);
        font-size: 13px;
        font-weight: 500;
        color: var(--cb-fg);
        cursor: pointer;
        transition: background 0.12s;
      }
      .cb-btn:hover:not(:disabled) {
        background: var(--cb-bg-2);
      }
      .cb-btn:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }
      .cb-btn-primary {
        background: var(--cb-fg);
        color: var(--cb-bg);
        border-color: var(--cb-fg);
      }
      .cb-btn-primary:hover:not(:disabled) {
        background: #000;
      }
      .cb-btn-icon {
        font-size: 12px;
      }
      .cb-link-btn {
        background: none;
        border: none;
        color: var(--cb-accent);
        font-size: 12px;
        cursor: pointer;
        padding: 0 0 0 12px;
        font-weight: 500;
      }
      .cb-link-btn:hover {
        text-decoration: underline;
      }

      /* Preview strip */
      .cb-preview-strip {
        display: flex;
        align-items: center;
        justify-content: space-between;
        background: var(--cb-bg-2);
        border-radius: var(--cb-radius);
        padding: 12px 14px;
        margin-bottom: 16px;
      }
      .cb-preview-left {
        display: flex;
        align-items: center;
        gap: 12px;
      }
      .cb-status-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: var(--cb-success);
        transition: background 0.2s;
      }
      .cb-status-loading {
        background: var(--cb-warning);
        animation: cb-pulse 1.2s ease-in-out infinite;
      }
      .cb-status-error {
        background: var(--cb-danger);
      }
      @keyframes cb-pulse {
        0%, 100% { opacity: 1; }
        50% { opacity: 0.4; }
      }
      .cb-preview-label {
        font-size: 12px;
        color: var(--cb-fg-2);
      }
      .cb-preview-count {
        font-size: 22px;
        font-weight: 500;
      }
      .cb-preview-meta {
        font-size: 11px;
        color: var(--cb-fg-3);
      }

      /* Body grid */
      .cb-body {
        display: grid;
        grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr);
        gap: 16px;
      }
      @media (max-width: 900px) {
        .cb-body {
          grid-template-columns: 1fr;
        }
      }

      .cb-section-label {
        font-size: 12px;
        font-weight: 500;
        color: var(--cb-fg-2);
        margin-bottom: 8px;
        display: flex;
        align-items: center;
      }
      .cb-muted {
        color: var(--cb-fg-3);
        font-weight: 400;
        margin-left: 4px;
      }

      /* Filter list */
      .cb-filter-list {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .cb-empty {
        text-align: center;
        padding: 28px 16px;
        color: var(--cb-fg-3);
        font-size: 13px;
        border: 1px dashed var(--cb-border);
        border-radius: var(--cb-radius);
      }

      /* Filter row */
      .cb-row {
        display: grid;
        grid-template-columns: 170px 130px minmax(0, 1fr) 28px;
        gap: 8px;
        align-items: center;
        background: var(--cb-bg);
        border: 1px solid var(--cb-border);
        border-radius: var(--cb-radius);
        padding: 8px 10px;
      }
      @media (max-width: 700px) {
        .cb-row {
          grid-template-columns: 1fr 1fr 28px;
        }
        .cb-row > *:nth-child(3) {
          grid-column: 1 / span 3;
        }
      }
      .cb-input {
        height: 32px;
        font-size: 13px;
        padding: 0 8px;
        border: 1px solid var(--cb-border);
        border-radius: 6px;
        background: var(--cb-bg);
        color: var(--cb-fg);
        outline: none;
        font-family: inherit;
        min-width: 0;
        width: 100%;
        box-sizing: border-box;
      }
      .cb-input:focus {
        border-color: var(--cb-accent);
        box-shadow: 0 0 0 2px var(--cb-accent-bg);
      }
      .cb-row-remove {
        background: transparent;
        border: none;
        color: var(--cb-fg-3);
        cursor: pointer;
        height: 28px;
        width: 28px;
        border-radius: 4px;
        font-size: 18px;
        line-height: 1;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .cb-row-remove:hover {
        background: var(--cb-bg-2);
        color: var(--cb-danger);
      }

      /* Multi-input */
      .cb-multi {
        min-height: 32px;
        border: 1px solid var(--cb-border);
        border-radius: 6px;
        padding: 3px 4px;
        background: var(--cb-bg);
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 3px;
      }
      .cb-multi:focus-within {
        border-color: var(--cb-accent);
        box-shadow: 0 0 0 2px var(--cb-accent-bg);
      }
      .cb-chip {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        background: var(--cb-accent-bg);
        color: var(--cb-accent);
        padding: 2px 8px;
        border-radius: 6px;
        font-size: 12px;
      }
      .cb-chip-x {
        background: transparent;
        border: none;
        color: inherit;
        cursor: pointer;
        padding: 0;
        font-size: 14px;
        line-height: 1;
      }
      .cb-multi-select,
      .cb-multi-input {
        border: none;
        background: transparent;
        outline: none;
        height: 24px;
        flex: 1;
        min-width: 90px;
        font-size: 13px;
        font-family: inherit;
        color: var(--cb-fg);
        padding: 0 4px;
      }
      .cb-range-pair {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 6px;
      }

      /* Add button */
      .cb-add-btn {
        margin-top: 10px;
        width: 100%;
        height: 36px;
        background: transparent;
        border: 1px dashed var(--cb-border-strong);
        border-radius: var(--cb-radius);
        font-size: 13px;
        color: var(--cb-fg-2);
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        font-family: inherit;
      }
      .cb-add-btn:hover {
        background: var(--cb-bg-2);
        color: var(--cb-fg);
      }
      .cb-add-icon {
        font-size: 16px;
        line-height: 1;
      }

      /* Field picker */
      .cb-picker {
        margin-top: 8px;
        background: var(--cb-bg);
        border: 1px solid var(--cb-border-strong);
        border-radius: var(--cb-radius);
        padding: 8px;
      }
      .cb-picker-search {
        margin-bottom: 8px;
      }
      .cb-picker-list {
        max-height: 320px;
        overflow-y: auto;
      }
      .cb-picker-group-label {
        font-size: 10px;
        font-weight: 600;
        color: var(--cb-fg-3);
        text-transform: uppercase;
        letter-spacing: 0.6px;
        padding: 8px 6px 4px;
      }
      .cb-picker-item {
        padding: 7px 8px;
        font-size: 13px;
        cursor: pointer;
        border-radius: 4px;
        display: flex;
        justify-content: space-between;
        align-items: center;
      }
      .cb-picker-item:hover {
        background: var(--cb-bg-2);
      }
      .cb-picker-type {
        font-size: 11px;
        color: var(--cb-fg-3);
      }
      .cb-picker-empty {
        padding: 12px;
        color: var(--cb-fg-3);
        font-size: 13px;
        text-align: center;
      }

      /* JSON panel */
      .cb-col-json {
        position: sticky;
        top: 16px;
        align-self: flex-start;
      }
      .cb-json {
        background: var(--cb-bg-2);
        border-radius: var(--cb-radius);
        padding: 12px;
        font-family: 'SF Mono', Monaco, Consolas, 'Courier New', monospace;
        font-size: 11.5px;
        line-height: 1.55;
        color: var(--cb-fg);
        margin: 0;
        overflow-x: auto;
        max-height: 520px;
        overflow-y: auto;
        white-space: pre;
      }
    `,
  ],
})
export class CohortBuilderComponent implements OnInit, OnDestroy {
  /** Optional initial state if you're editing an existing cohort */
  @Input() initialFilters: FilterRow[] | null = null;
  @Input() initialName: string = '';
  @Input() initialDescription: string = '';

  /** Emits whenever the query changes (debounced) */
  @Output() queryChange = new EventEmitter<any>();
  /** Emits when the user clicks "Save cohort" */
  @Output() save = new EventEmitter<SavedCohort>();

  fieldGroups = FILTER_FIELDS;
  activeFilters: FilterRow[] = [];
  cohortName = '';
  cohortDescription = '';
  pickerOpen = false;
  pickerSearch = '';
  copyLabel = 'Copy query';

  preview: PreviewResult = { count: null, loading: false, error: false };
  jsonText = '{}';

  private nextId = 1;
  private queryChange$ = new Subject<any>();
  private sub = new Subscription();

  constructor(
    public cdr: ChangeDetectorRef,
    private api: CohortApiService,
  ) {}

  ngOnInit(): void {
    this.cohortName = this.initialName || '';
    this.cohortDescription = this.initialDescription || '';

    if (this.initialFilters?.length) {
      this.activeFilters = this.initialFilters.map((f) => ({ ...f, id: this.nextId++ }));
    } else {
      // Seed with a sensible example so the empty state isn't the first impression
      this.activeFilters = [
        { id: this.nextId++, field: 'stage', op: '$in', value: ['Qualified', 'Negotiation'] },
        { id: this.nextId++, field: 'city', op: '$eq', value: 'Dubai' },
        { id: this.nextId++, field: 'isContacted', op: '$eq', value: true },
      ];
    }

    this.sub.add(
      this.queryChange$
        .pipe(
          debounceTime(500),
          distinctUntilChanged((a, b) => JSON.stringify(a) === JSON.stringify(b)),
          switchMap((query) => {
            this.preview = { ...this.preview, loading: true, error: false };
            this.cdr.markForCheck();
            return this.api.previewCount(query).pipe(
              catchError(() => {
                this.preview = { count: null, loading: false, error: true };
                this.cdr.markForCheck();
                return of(null);
              }),
            );
          }),
        )
        .subscribe((count) => {
          if (count !== null) {
            this.preview = { count, loading: false, error: false };
            this.cdr.markForCheck();
          }
        }),
    );

    this.recompute();
  }

  ngOnDestroy(): void {
    this.sub.unsubscribe();
  }

  /* --------------------------------------------------------------------- */
  /* Field / filter management                                             */
  /* --------------------------------------------------------------------- */

  get hasFilters(): boolean {
    return this.activeFilters.length > 0;
  }

  get previewMetaText(): string {
    if (this.preview.loading) return 'Updating...';
    if (this.preview.error) return 'Preview failed';
    return 'Updated just now · stub data';
  }

  get filteredFieldGroups(): FilterFieldGroup[] {
    const search = this.pickerSearch.toLowerCase().trim();
    if (!search) return this.fieldGroups;
    return this.fieldGroups
      .map((g) => ({
        ...g,
        fields: g.fields.filter(
          (f) => f.label.toLowerCase().includes(search) || f.key.toLowerCase().includes(search),
        ),
      }))
      .filter((g) => g.fields.length > 0);
  }

  trackById = (_: number, f: FilterRow) => f.id;

  getFieldDef(key: string): FilterFieldDef | undefined {
    for (const g of this.fieldGroups) {
      const f = g.fields.find((x) => x.key === key);
      if (f) return f;
    }
    return undefined;
  }

  getOpLabel(op: MongoOp, f: FilterRow): string {
    const def = this.getFieldDef(f.field);
    if (op === '$exists' && def?.type === 'exists') {
      return f.value === true ? 'exists' : 'does not exist';
    }
    return OP_LABELS[op] || op;
  }

  getRemainingOptions(f: FilterRow): string[] {
    const def = this.getFieldDef(f.field);
    if (!def?.options) return [];
    const selected = Array.isArray(f.value) ? f.value : [];
    return def.options.filter((o) => !selected.includes(o));
  }

  toggleFieldPicker(): void {
    this.pickerOpen = !this.pickerOpen;
    this.pickerSearch = '';
  }

  selectField(key: string): void {
    const def = this.getFieldDef(key);
    if (!def) return;
    this.activeFilters = [
      ...this.activeFilters,
      {
        id: this.nextId++,
        field: key,
        op: def.ops[0],
        value: this.defaultValueFor(def),
      },
    ];
    this.pickerOpen = false;
    this.pickerSearch = '';
    this.recompute();
  }

  changeField(id: number, newKey: string): void {
    const def = this.getFieldDef(newKey);
    if (!def) return;
    this.activeFilters = this.activeFilters.map((f) =>
      f.id === id
        ? { ...f, field: newKey, op: def.ops[0], value: this.defaultValueFor(def) }
        : f,
    );
    this.recompute();
  }

  removeFilter(id: number): void {
    this.activeFilters = this.activeFilters.filter((f) => f.id !== id);
    this.recompute();
  }

  clearAll(): void {
    this.activeFilters = [];
    this.recompute();
  }

  updateOp(id: number, op: MongoOp): void {
    this.activeFilters = this.activeFilters.map((f) => {
      if (f.id !== id) return f;
      const def = this.getFieldDef(f.field);
      // For daterange, swapping between single-op and "between" needs different value shape
      if (def?.type === 'daterange') {
        if (op === 'between' && (typeof f.value === 'string' || !f.value)) {
          return { ...f, op, value: { from: '', to: '' } };
        }
        if (op !== 'between' && f.value && typeof f.value === 'object') {
          return { ...f, op, value: '' };
        }
      }
      return { ...f, op };
    });
    this.recompute();
  }

  updateValue(id: number, value: any): void {
    this.activeFilters = this.activeFilters.map((f) =>
      f.id === id ? { ...f, value } : f,
    );
    this.recompute();
  }

  updateRange(id: number, side: 'from' | 'to', value: string): void {
    this.activeFilters = this.activeFilters.map((f) =>
      f.id === id ? { ...f, value: { ...f.value, [side]: value } } : f,
    );
    this.recompute();
  }

  addChip(id: number, val: string): void {
    if (!val) return;
    this.activeFilters = this.activeFilters.map((f) => {
      if (f.id !== id) return f;
      const list = Array.isArray(f.value) ? f.value : [];
      if (list.includes(val)) return f;
      return { ...f, value: [...list, val] };
    });
    this.recompute();
  }

  addMultiText(event: Event, id: number): void {
    const input = event.target as HTMLInputElement;
    const val = input.value.trim();
    if (!val) return;
    this.addChip(id, val);
    input.value = '';
  }

  removeChip(id: number, val: string): void {
    this.activeFilters = this.activeFilters.map((f) =>
      f.id === id && Array.isArray(f.value)
        ? { ...f, value: f.value.filter((v: string) => v !== val) }
        : f,
    );
    this.recompute();
  }

  markDirty(): void {
    this.cdr.markForCheck();
  }

  /* --------------------------------------------------------------------- */
  /* Query building                                                         */
  /* --------------------------------------------------------------------- */

  private defaultValueFor(def: FilterFieldDef): any {
    switch (def.type) {
      case 'multiselect':
      case 'multitext':
        return [];
      case 'boolean':
      case 'exists':
        return true;
      case 'daterange':
        return def.ops[0] === 'between' ? { from: '', to: '' } : '';
      default:
        return '';
    }
  }

  buildQuery(): any {
    const conditions: any[] = [];
    for (const f of this.activeFilters) {
      const def = this.getFieldDef(f.field);
      if (!def) continue;
      let cond: any = null;

      if (def.type === 'multiselect' || def.type === 'multitext') {
        if (!Array.isArray(f.value) || f.value.length === 0) continue;
        cond = { [f.field]: { [f.op]: f.value } };
      } else if (def.type === 'daterange') {
        if (f.op === 'between') {
          const v = f.value || {};
          if (!v.from && !v.to) continue;
          const inner: any = {};
          if (v.from) inner['$gte'] = { $date: v.from };
          if (v.to) inner['$lte'] = { $date: v.to };
          cond = { [f.field]: inner };
        } else {
          if (!f.value) continue;
          cond = { [f.field]: { [f.op]: { $date: f.value } } };
        }
      } else if (def.type === 'exists') {
        cond = { [f.field]: { $exists: f.value } };
      } else if (def.type === 'number') {
        if (f.value === '' || f.value === null || f.value === undefined) continue;
        cond = { [f.field]: { [f.op]: Number(f.value) } };
      } else if (def.type === 'boolean') {
        cond = { [f.field]: { [f.op]: f.value } };
      } else {
        // text
        if (f.value === '' || f.value === null || f.value === undefined) continue;
        if (f.op === '$regex') {
          cond = { [f.field]: { $regex: f.value, $options: 'i' } };
        } else {
          cond = { [f.field]: { [f.op]: f.value } };
        }
      }
      if (cond) conditions.push(cond);
    }
    if (conditions.length === 0) return {};
    if (conditions.length === 1) return conditions[0];
    return { $and: conditions };
  }

  private recompute(): void {
    const query = this.buildQuery();
    this.jsonText = JSON.stringify(query, null, 2);
    this.queryChange.emit(query);
    this.queryChange$.next(query);
    this.cdr.markForCheck();
  }

  /* --------------------------------------------------------------------- */
  /* Actions                                                                */
  /* --------------------------------------------------------------------- */

  copyQuery(): void {
    const text = this.jsonText;
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text).then(() => {
        this.copyLabel = 'Copied!';
        this.cdr.markForCheck();
        setTimeout(() => {
          this.copyLabel = 'Copy query';
          this.cdr.markForCheck();
        }, 1500);
      });
    }
  }

  onSave(): void {
    const payload: SavedCohort = {
      name: this.cohortName || 'Untitled cohort',
      description: this.cohortDescription || '',
      query: this.buildQuery(),
    };
    this.save.emit(payload);
    // Stubbed call — replace with router or toast on success
    this.api.saveCohort(payload).subscribe((res) => {
      console.log('[CohortBuilder] saved:', res);
    });
  }
}