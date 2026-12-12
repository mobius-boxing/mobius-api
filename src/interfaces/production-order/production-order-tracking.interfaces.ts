import type {
  ISupplierPurchaseOrderLine,
  ISupplierReceipt,
} from "../supplier-purchase-order/supplier-purchase-order.interfaces";

export const STEP_STATUSES = ["pending", "done", "skipped"] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];
export const STEP_UNITS = ["sheets", "units"] as const;
export type StepUnit = (typeof STEP_UNITS)[number];

export interface IProductionReport {
  uuid: string;
  unit: StepUnit;
  inputQuantity: number;
  producedQuantity: number;
  wasteQuantity: number;
  machine: { uuid: string; code: string | null } | null;
  operator: string;
  notes: string | null;
  reportedAt: Date;
  reportedByUser: string;
  voidedAt: Date | null;
  voidedByUser: string | null;
  createdAt: Date;
}

export interface ITrackingStep {
  uuid: string;
  number: number;
  name: string;
  machineType: { uuid: string } | null;
  isSupplier: boolean;
  convertsToUnits: boolean;
  unit: StepUnit;
  status: StepStatus;
  closesRoute: boolean;
  inputQuantity: number | null;
  producedQuantity: number | null;
  wasteQuantity: number | null;
  closedAt: Date | null;
  closedByUser: string | null;
  skipReason: string | null;
}

export interface ITrackingCandidateMachine {
  uuid: string;
  code: string | null;
  description: string | null;
  isPrimary: boolean;
}

export interface ITrackingFinish {
  quantity: number;
  consumedQuantity: number;
  warehouse: { uuid: string; name: string };
  productStock: { uuid: string };
}

export interface ITrackingStepDetail extends ITrackingStep {
  reports: IProductionReport[];
  candidateMachines: ITrackingCandidateMachine[];
  receipts: ISupplierReceipt[];
  finish: ITrackingFinish | null;
}

/** Exactly the `GET /supplier-purchase-orders/lines` row. */
export type ITrackingSupplierLine = ISupplierPurchaseOrderLine & {
  receivedUnits: number;
  purchaseOrder: {
    uuid: string;
    number: number;
    status: string;
    sentAt: Date | null;
  };
  supplier: { uuid: string; code: string };
  defaultWarehouse: { uuid: string; name: string } | null;
};

export interface ITrackingOrder {
  uuid: string;
  number: string;
  product: { uuid: string; code: string; description: string | null };
  customer: { uuid: string; name: string } | null;
  quantity: number;
  deliveryDate: Date | null;
  finished: boolean;
  completedAt: Date | null;
  completedByUser: string | null;
  sheetsPerUnit: number;
  currentStepUuid: string | null;
  steps: ITrackingStep[];
  supplierLine: ITrackingSupplierLine | null;
}

export interface ITrackingOrderDetail extends Omit<ITrackingOrder, "steps"> {
  steps: ITrackingStepDetail[];
}

export interface ITrackingSummary {
  open: number;
  finished: number;
  byMachineType: {
    machineType: { uuid: string; name: string };
    isSupplier: boolean;
    count: number;
  }[];
  unassigned: number;
}

export interface IPalletLabelData {
  productionOrder: { uuid: string; number: string };
  customer: { name: string } | null;
  deliveryAddress: string | null;
  salesOrder: { number: string; purchaseOrder: string | null } | null;
  orderedQuantity: number;
  finishedQuantity: number | null;
  product: {
    uuid: string;
    code: string;
    description: string | null;
    palletizing: {
      boxesPerPackage: number | null;
      packagesPerPallet: number | null;
      packagesPerLevel: number | null;
      levelsPerPallet: number | null;
    };
  };
  route: { number: number; name: string; status: StepStatus }[];
  palletization: {
    uuid: string;
    name: string;
    boxesPerPackage: number;
    packagesPerLevel: number;
    levelsPerPallet: number;
    additionalPackages: number;
    boxesPerPallet: number;
  } | null;
  labelsPerPallet: number;
  labelText: string | null;
}

export type ConsumedStockEntry = { productStockId: number; quantity: number };

/** The stored step row with its numeric ids — internal, never serialised. */
export interface IProductionOrderStepRow {
  id: number;
  uuid: string;
  companyId: number;
  productionOrderId: number;
  number: number;
  routeStageId: number | null;
  machineTypeId: number | null;
  name: string;
  isSupplier: boolean;
  convertsToUnits: boolean;
  unit: StepUnit;
  sheetsPerUnit: number;
  status: StepStatus;
  closedAt: Date | null;
  closedByUser: string | null;
  skipReason: string | null;
  finishedQuantity: number | null;
  finishedProductStockId: number | null;
  consumedStock: ConsumedStockEntry[] | null;
  createdAt: Date;
  updatedAt: Date;
}

/** The stored report row — internal. */
export interface IProductionReportRow {
  id: number;
  uuid: string;
  companyId: number;
  stepId: number;
  unit: StepUnit;
  inputQuantity: number;
  producedQuantity: number;
  wasteQuantity: number;
  machineId: number | null;
  operator: string;
  notes: string | null;
  reportedAt: Date;
  reportedByUser: string;
  voidedAt: Date | null;
  voidedByUser: string | null;
  createdAt: Date;
}

/** The production order columns the state machine reads — internal. */
export interface ITrackedOrderRow {
  id: number;
  uuid: string;
  companyId: number;
  number: string;
  productId: number;
  orderDataId: number | null;
  routeId: number | null;
  productionRouteId: number | null;
  quantity: number;
  completedAt: Date | null;
  voidedAt: Date | null;
}

/** What a step snapshot is built from (I-2). */
export type StepSnapshotInput = {
  routeStageId: number;
  machineTypeId: number | null;
  name: string;
  isSupplier: boolean;
  convertsToUnits: boolean;
};
