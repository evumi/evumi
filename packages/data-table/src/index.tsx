import {useDataTableTranslations} from "./provider";
export {DataTableProvider,useDataTableTranslations} from "./provider";
export {dataTableTranslations} from "./locales";
export {DataTablePagination} from "./pagination";
import {
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
  type SortingState,
  type OnChangeFn,
  type RowData,
} from "@tanstack/react-table";
import { useState } from "react";
import { Button } from "@evumi/ui/components/button";
import {
  Table,
  TableHeader,
  TableHead,
  TableBody,
  TableCell,
  TableRow,
  TableCaption,
} from "@evumi/ui/components/table";
declare module "@tanstack/react-table" {
  interface ColumnMeta<TData extends RowData, TValue> {
    align?: "left" | "right";
    width?: number;
  }
}
export function DataTable<T>({
  data,
  columns,
  label,
  empty,
  ranking = false,
  minWidth,
  enableSorting = true,
  sorting: controlledSorting,
  onSortingChange,
  manualSorting = false,
}: {
  data: T[];
  columns: ColumnDef<T, any>[];
  label: string;
  empty?: string;
  ranking?: boolean;
  minWidth?: number;
  enableSorting?: boolean;
  sorting?: SortingState;
  onSortingChange?: OnChangeFn<SortingState>;
  manualSorting?: boolean;
}) {
  const t=useDataTableTranslations();
  const [sorting, setSorting] = useState<SortingState>([]);
  const table = useReactTable({
    data,
    columns,
    enableSorting,
    manualSorting,
    enableMultiSort: !manualSorting,
    enableSortingRemoval: !manualSorting,
    defaultColumn: { size: 96 },
    state: { sorting: controlledSorting ?? sorting },
    onSortingChange: onSortingChange ?? setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });
  return (
    <div
      className={`relative min-w-0 overflow-auto ${ranking ? "[--ui-table-row-border-width:0px]" : ""}`}
    >
      <Table
        style={minWidth === undefined ? undefined : { minWidth }}
        className={`table-fixed ${columns.length > 3 ? "min-w-[420px]" : columns.length > 2 ? "min-w-[300px]" : ""}`}
      >
        <TableCaption className="sr-only">{label}</TableCaption>
        <TableHeader
          className={ranking ? "bg-transparent [&_tr]:border-0" : "bg-muted/40"}
        >
          {table.getHeaderGroups().map((group) => (
            <TableRow key={group.id} className="hover:bg-transparent">
              {group.headers.map((header, i) => (
                <TableHead
                  key={header.id}
                  className={`${(header.column.columnDef.meta?.align ?? (i > 0 ? "right" : "left")) === "right" ? "text-right" : "text-left"} ${ranking ? "h-8 px-2 first:pl-0 last:pr-0" : "px-3"} font-medium`}
                  style={
                    header.column.columnDef.meta?.width
                      ? { width: header.column.columnDef.meta.width }
                      : i > 0
                        ? { width: header.column.columnDef.size || 96 }
                        : undefined
                  }
                  aria-sort={
                    header.column.getIsSorted() === "asc"
                      ? "ascending"
                      : header.column.getIsSorted() === "desc"
                        ? "descending"
                        : "none"
                  }
                >
                  {header.isPlaceholder ? null : header.column.getCanSort() ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      className={`h-8 min-h-8 px-0 text-muted-foreground hover:bg-transparent ${(header.column.columnDef.meta?.align ?? (i > 0 ? "right" : "left")) === "right" ? "ml-auto" : ""}`}
                      onClick={header.column.getToggleSortingHandler()}
                    >
                      {flexRender(
                        header.column.columnDef.header,
                        header.getContext(),
                      )}
                      {header.column.getIsSorted() ? (
                        <span aria-hidden="true">
                          {header.column.getIsSorted() === "asc" ? "↑" : "↓"}
                        </span>
                      ) : null}
                    </Button>
                  ) : (
                    flexRender(
                      header.column.columnDef.header,
                      header.getContext(),
                    )
                  )}
                </TableHead>
              ))}
            </TableRow>
          ))}
        </TableHeader>
        <TableBody>
          {table.getRowModel().rows.map((row) => (
            <TableRow
              key={row.id}
              className={ranking ? "border-0 hover:bg-transparent" : ""}
            >
              {row.getVisibleCells().map((cell, i) => (
                <TableCell
                  key={cell.id}
                  className={`${ranking ? "px-2 py-0.5 first:pl-0 last:pr-0" : "py-3"} ${(cell.column.columnDef.meta?.align ?? (i > 0 ? "right" : "left")) === "right" ? "text-right tabular-nums" : "text-left whitespace-normal break-words"}`}
                >
                  {flexRender(cell.column.columnDef.cell, cell.getContext())}
                </TableCell>
              ))}
            </TableRow>
          ))}
          {!data.length && (
            <TableRow className="hover:bg-transparent">
              <TableCell
                colSpan={columns.length}
                className="h-36 text-center text-sm text-muted-foreground"
              >
                {empty ?? t("noResults")}
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
    </div>
  );
}

export {
  useReactTable,
  getCoreRowModel,
  flexRender,
  type ColumnDef,
  type SortingState,
  type VisibilityState,
} from "@tanstack/react-table";
