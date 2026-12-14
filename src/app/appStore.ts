import type { QuantityAddress } from '../appbox/editableCells';
import type { AssignmentEdit } from '../appbox/editableCatalog';
import type { QuantityEditor } from '../appbox/quantityEditor';
import type { TransferConditionChange } from '../domain/rebalancing/transferConditions';
import { createContext, useContext } from 'react';
import type { CatalogBase, CatalogChange } from '../domain/catalogChange';
import type { SupplierCatalog } from '../domain/supplierCatalog';
import type {
  WorkspaceData,
  WorkspaceFile,
  StoredWorkspace,
} from '../domain/workspace';

export interface AppState extends WorkspaceData {
  /** A legacy branch spelling was repaired on read and can be saved with the next write. */
  minMaxBranchNamesRepaired?: true;
  catalog: SupplierCatalog | null;
  workspaceId: string;
  workspaceRevision: number;
  appBoxQuantityRevision?: number;
  snapshotId: string;
  workspaceCreatedAt: string;
  importEpoch: number;
  toast: string | null;
  minMaxLoading: boolean;
  supplierLoading: boolean;
  pendingFiles?: WorkspaceFile[];
  storageError?: string | null;
}
export type StatePatch =
  | Partial<AppState>
  | ((current: AppState) => Partial<AppState>);

export type WorkspaceRebaseCheck = (before: AppState, latest: AppState) => void;

export interface Store {
  state: AppState;
  set: (patch: StatePatch) => void;
  commit?: (patch: StatePatch, rebase?: WorkspaceRebaseCheck) => Promise<void>;
  saving?: boolean;
  postTransfers?: (expectedRevision: number, patch: (current: AppState) => Partial<AppState>) => Promise<void>;
  restore?: (workspace: StoredWorkspace) => Promise<void>;
  shared?: {
    team: string | null;
    actionBlocked?: string;
    checkNeeded?: boolean;
    checkAction?: () => void;
    editable: boolean;
    sessionEditable?: boolean;
    catalogReadOnly: boolean;
    catalogRevision: number | null;
    sourceConnected: boolean;
    workspaceCatalog?: boolean;
    sourceUnavailable: boolean;
    setDraft: (key: string, discard?: () => void) => void;
    quantityBusy?: (address: QuantityAddress) => boolean;
    quantityEditor?: QuantityEditor;
    changeTransferCondition?: (change: TransferConditionChange) => Promise<void>;
    beginAssignment?: (skuCode: string, onLost: (error: Error) => void) => Promise<AssignmentEdit>;
    changeCatalog: (change: CatalogChange, toast: string, base?: CatalogBase) => Promise<void>;
    openReport?: (patch: Partial<AppState>) => Promise<void>;
  };
}

export const StoreContext = createContext<Store | null>(null);

export function useStore(): Store {
  const store = useContext(StoreContext);
  if (!store) {
    throw new Error('StoreContext is missing');
  }
  return store;
}
