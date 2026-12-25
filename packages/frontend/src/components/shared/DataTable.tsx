import { useEffect, useRef, useState } from 'react';
import {
  type ColumnDef,
  columnFilteringFeature,
  createFilteredRowModel,
  createPaginatedRowModel,
  createSortedRowModel,
  globalFilteringFeature,
  rowPaginationFeature,
  rowSelectionFeature,
  rowSortingFeature,
  sortFn_alphanumeric,
  sortFn_datetime,
  sortFn_text,
  tableFeatures,
  useTable,
  type RowData,
  type RowSelectionState,
  type SortingState,
} from '@tanstack/react-table';
import { ChevronDown, ChevronUp, ChevronsUpDown, Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { cn } from '@/lib/utils';

// Shared across every DataTable instance so all page column defs can be
// typed against the same TFeatures without each page building its own.
const dataTableFeatures = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns: {
    alphanumeric: sortFn_alphanumeric,
    datetime: sortFn_datetime,
    text: sortFn_text,
  },
  // globalFilteringFeature requires columnFilteringFeature to be present,
  // even though this app only ever uses the global (not per-column) filter.
  columnFilteringFeature,
  globalFilteringFeature,
  filteredRowModel: createFilteredRowModel(),
  rowPaginationFeature,
  paginatedRowModel: createPaginatedRowModel(),
  rowSelectionFeature,
});

export type DataTableFeatures = typeof dataTableFeatures;

interface DataTableProps<TData extends RowData> {
  columns: ColumnDef<DataTableFeatures, TData>[];
  data: TData[];
  searchKey?: string;
  searchPlaceholder?: string;
  pageSize?: number;
  /** Adds a checkbox column and reports the currently-selected rows' data as they change. */
  enableRowSelection?: boolean;
  /** Required when enableRowSelection is true, so selection survives sorting/filtering/paging. */
  getRowId?: (row: TData) => string;
  onSelectionChange?: (selected: TData[]) => void;
  /** Change this value to clear the row selection, e.g. after a bulk action went through. */
  selectionResetKey?: string | number;
  /** Extra classes for a row, e.g. to tint the rows that need attention. */
  rowClassName?: (row: TData) => string | undefined;
  /** Makes rows clickable. Clicks on a control inside the row (checkbox, button, link, menu) do not count. */
  onRowClick?: (row: TData) => void;
  /** Reports every row the table shows across all its pages, in display order (after the text filter and the sort), whenever that changes. */
  onVisibleRowsChange?: (rows: TData[]) => void;
  /** Text for the search field, e.g. from the address; a new value replaces what is typed there. */
  searchValue?: string;
}

export function DataTable<TData extends RowData>({
  columns, data, searchKey, searchPlaceholder, pageSize = 20,
  enableRowSelection = false, getRowId, onSelectionChange,
  selectionResetKey, rowClassName, onRowClick, onVisibleRowsChange, searchValue,
}: DataTableProps<TData>) {
  const { t } = useTranslation();
  const [sorting, setSorting] = useState<SortingState>([]);
  const [globalFilter, setGlobalFilter] = useState(searchValue ?? '');
  useEffect(() => { if (searchValue !== undefined) setGlobalFilter(searchValue); }, [searchValue]);
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});
  const lastResetKey = useRef(selectionResetKey);
  useEffect(() => {
    if (lastResetKey.current === selectionResetKey) return;
    lastResetKey.current = selectionResetKey;
    setRowSelection({});
  }, [selectionResetKey]);

  const tableColumns = enableRowSelection
    ? [
        {
          id: '__select',
          header: ({ table }) => (
            <Checkbox
              checked={table.getIsAllPageRowsSelected()}
              onCheckedChange={(v) => table.toggleAllPageRowsSelected(!!v)}
              aria-label={t('common.selectAll')}
            />
          ),
          cell: ({ row }) => (
            <Checkbox
              checked={row.getIsSelected()}
              onCheckedChange={(v) => row.toggleSelected(!!v)}
              onClick={(e) => e.stopPropagation()}
              aria-label={t('components.dataTable.selectRow')}
            />
          ),
        } as ColumnDef<DataTableFeatures, TData>,
        ...columns,
      ]
    : columns;

  const table = useTable({
    features: dataTableFeatures,
    data,
    columns: tableColumns,
    getRowId: getRowId as ((row: TData) => string) | undefined,
    enableRowSelection,
    onSortingChange: setSorting,
    onGlobalFilterChange: setGlobalFilter,
    onRowSelectionChange: setRowSelection,
    state: { sorting, globalFilter, rowSelection },
    initialState: { pagination: { pageIndex: 0, pageSize } },
  });

  useEffect(() => {
    if (enableRowSelection) onSelectionChange?.(table.getSelectedRowModel().rows.map((r) => r.original));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rowSelection]);

  useEffect(() => {
    onVisibleRowsChange?.(table.getPrePaginatedRowModel().rows.map((r) => r.original));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, globalFilter, sorting]);

  return (
    <div className="space-y-3">
      {searchKey !== undefined && (
        <div className="relative max-w-sm">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input
            placeholder={searchPlaceholder ?? t('components.dataTable.searchPlaceholder')}
            value={globalFilter}
            onChange={(e) => setGlobalFilter(e.target.value)}
            className="pl-8 h-9"
          />
        </div>
      )}

      {/* A table wider than its container scrolls sideways instead of cutting off its last columns. */}
      <div className="card-hero rounded-md border border-border lounge:border-0 overflow-x-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
        <table className="w-full text-sm">
          <thead>
            {table.getHeaderGroups().map((hg) => (
              <tr key={hg.id} className="border-b border-border bg-muted/30 lounge:border-b-2 lounge:border-foreground/80 lounge:bg-transparent">
                {hg.headers.map((header) => (
                  <th
                    key={header.id}
                    className={cn(
                      'h-10 px-3 text-left align-middle font-medium text-muted-foreground',
                      header.column.getCanSort() && 'cursor-pointer select-none hover:text-foreground transition-colors',
                    )}
                    onClick={header.column.getToggleSortingHandler()}
                  >
                    <div className="flex items-center gap-1">
                      {header.isPlaceholder ? null : <table.FlexRender header={header} />}
                      {header.column.getCanSort() && (
                        <span className="ml-1">
                          {header.column.getIsSorted() === 'asc' ? (
                            <ChevronUp className="h-3 w-3" />
                          ) : header.column.getIsSorted() === 'desc' ? (
                            <ChevronDown className="h-3 w-3" />
                          ) : (
                            <ChevronsUpDown className="h-3 w-3 opacity-70" />
                          )}
                        </span>
                      )}
                    </div>
                  </th>
                ))}
              </tr>
            ))}
          </thead>
          <tbody>
            {table.getRowModel().rows?.length ? (
              table.getRowModel().rows.map((row) => (
                <tr
                  key={row.id}
                  className={cn(
                    'border-b border-border last:border-0 hover:bg-muted/20 transition-colors',
                    onRowClick && 'cursor-pointer',
                    rowClassName?.(row.original),
                  )}
                  onClick={onRowClick ? (e) => {
                    if ((e.target as HTMLElement).closest('button, a, input, label, [role="checkbox"], [role="menuitem"]')) return;
                    onRowClick(row.original);
                  } : undefined}
                >
                  {row.getAllCells().map((cell) => (
                    <td key={cell.id} className="px-3 py-2.5 align-middle">
                      <table.FlexRender cell={cell} />
                    </td>
                  ))}
                </tr>
              ))
            ) : (
              <tr>
                <td colSpan={columns.length} className="h-24 text-center text-muted-foreground">
                  {t('common.noResults')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {table.getPageCount() > 1 && (
        <div className="flex items-center justify-between">
          <p className="text-xs text-muted-foreground">
            {t('components.dataTable.resultCount', { count: table.getFilteredRowModel().rows.length })}
          </p>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => table.previousPage()} disabled={!table.getCanPreviousPage()}>
              {t('components.dataTable.previous')}
            </Button>
            <span className="text-xs text-muted-foreground font-mono-data">
              {table.state.pagination.pageIndex + 1} / {table.getPageCount()}
            </span>
            <Button variant="outline" size="sm" onClick={() => table.nextPage()} disabled={!table.getCanNextPage()}>
              {t('components.dataTable.next')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
