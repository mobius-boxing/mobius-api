import { Request, Response, NextFunction } from "express";
import { v4 as uuidv4 } from "uuid";
import { setAuditAction } from "../../database/audit-context";
import { QuotationDAO } from "../../dao/quotation/quotation.dao";
import { SalesOrderDAO } from "../../dao/sales-order/sales-order.dao";
import { ProductionOrderGenerationService } from "../../services/production-order-generation.service";
import { OrderDeliveryService } from "../../services/order-delivery.service";
import { RbacService } from "../../services/rbac.service";
import { IPromisedQuantity } from "../../interfaces/production-order/production-order.interfaces";
import { IDeliveryRow } from "../../interfaces/order-delivery/order-delivery.interfaces";
import {
  ORDER_APPROVAL_MACHINES,
  orderApprovalPermissionCode,
} from "../../interfaces/sales-order/sales-order-approval.interfaces";
import { CoreClient } from "../../services/core-client.service";
import {
  IGenerateOrderResult,
  IQuotation,
  IQuotationRow,
  QUOTATION_SPEC_NUMBER_KEYS,
  QUOTATION_SPEC_TEXT_KEYS,
} from "../../interfaces/quotation/quotation.interfaces";
import {
  QuotationApprovalInputDTO,
  QuotationCostingFields,
  QuotationCostingPreviewInputDTO,
  QuotationCreateInputDTO,
  QuotationCreateProductInputDTO,
  QuotationGenerateOrderInputDTO,
  QuotationUpdateInputDTO,
  SPEC_BODY_KEYS,
} from "../../dto/input/quotation";
import { QuoteCostingRuleError } from "../../services/quote-costing/quote-costing.errors";
import { ProductController } from "../product/product.controller";
import { ProductDAO } from "../../dao/product/product.dao";
import {
  CostingWrite,
  ProposalWrite,
  proposalView,
} from "../../dao/quotation/quotation-costing.dao";
import type { CostingProposalInput } from "../../services/quote-costing/quote-costing.resolver";

/**
 * `/api/quotations` — hand-rolled rather than `BaseCrudController`: the
 * generate-order verb writes two entities and the approval/ordered guards
 * (I-4, C-8) sit between a read and every write. Every lookup is scoped to the
 * caller's `req.companyId` (L-009); a uuid of another company is a 404.
 */
export class QuotationController {
  private dao = new QuotationDAO();
  private salesOrders = new SalesOrderDAO();
  private generation = new ProductionOrderGenerationService();
  private deliveries = new OrderDeliveryService();

  private companyOf(req: Request, res: Response): number | null {
    if (req.companyId === undefined) {
      res
        .status(400)
        .json({ success: false, message: "A company is required" });
      return null;
    }
    return req.companyId;
  }

  private fail(
    res: Response,
    status: number,
    message: string,
    code?: string,
  ): void {
    res
      .status(status)
      .json({ success: false, message, ...(code ? { code } : {}) });
  }

  /** A rule violation carries its own status and code; any other DTO throw is a plain 400. */
  private invalid(
    req: Request,
    next: NextFunction,
    e: unknown,
    res?: Response,
  ): void {
    if (e instanceof QuoteCostingRuleError && res) {
      return this.fail(res, e.status, e.message, e.code);
    }
    req.statusCode = 400;
    next(new Error(e instanceof Error ? e.message : "Invalid request"));
  }

  /** Errors thrown by the write transaction (COSTING_INCOMPLETE, QUOTATION_ORDERED, ...) answer with their code. */
  private forward(res: Response, next: NextFunction, err: unknown): void {
    if (err instanceof QuoteCostingRuleError) {
      return this.fail(res, err.status, err.message, err.code);
    }
    next(err);
  }

  /** `cost` leaves the API only for callers with `quotations.costs.view` (I-12). */
  private async canViewCosts(req: Request): Promise<boolean> {
    const user = req.user;
    if (!user) return false;
    return RbacService.userHasPermission(
      user.userId,
      user.role,
      "quotations.costs.view",
    );
  }

  private proposalWrites(
    dto: QuotationCostingFields,
    zoneIds: Map<string, number>,
  ): ProposalWrite[] | undefined {
    return dto.proposals?.map((p) => ({
      uuid: p.uuid,
      quantity: p.quantity,
      freightType: p.freightType,
      deliveryZoneId:
        p.deliveryZoneUuid === null
          ? null
          : (zoneIds.get(p.deliveryZoneUuid.toLowerCase()) ?? null),
      truckType: p.truckType,
      truckSharePct: p.truckSharePct,
      ...(p.typedPrice !== undefined ? { typedPrice: p.typedPrice } : {}),
      isSelected: p.isSelected,
    }));
  }

  /** The row, or a written 404. */
  private async loadRow(
    req: Request,
    res: Response,
    companyId: number,
  ): Promise<IQuotationRow | null> {
    const row = await this.dao.getRowByUuid(req.params.uuid, companyId);
    if (!row) this.fail(res, 404, "Quotation not found");
    return row;
  }

  /** `undefined` = not sent, `null` = cleared, `false` = a 404 was written. */
  private async resolveSalesUser(
    uuid: string | null | undefined,
    companyId: number,
    res: Response,
  ): Promise<number | null | undefined | false> {
    if (uuid === undefined) return undefined;
    if (uuid === null) return null;
    const userId = await CoreClient.userIdByUuid(uuid);
    const [user] = userId ? await CoreClient.usersByIds([userId]) : [];
    if (!user || user.companyId !== companyId) {
      this.fail(res, 404, "Sales user not found");
      return false;
    }
    return user.id;
  }

  /** `undefined` = not sent, `false` = a 400 was written. */
  private async resolveDeliveries(
    inputs: Parameters<OrderDeliveryService["resolve"]>[0] | undefined,
    customerId: number,
    companyId: number,
    res: Response,
  ): Promise<IDeliveryRow[] | undefined | false> {
    if (inputs === undefined) return undefined;
    const resolved = await this.deliveries.resolve(
      inputs,
      customerId,
      companyId,
    );
    if (!resolved.ok) {
      this.fail(res, 400, resolved.message);
      return false;
    }
    return resolved.rows;
  }

  public async getAll(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const companyId = this.companyOf(req, res);
      if (companyId === null) return;
      res.status(200).json(await this.dao.getAllWithFilters(req, companyId));
    } catch (err) {
      next(err);
    }
  }

  public async getByUuid(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const companyId = this.companyOf(req, res);
      if (companyId === null) return;
      const data = await this.dao.getByUuid(
        req.params.uuid,
        companyId,
        await this.canViewCosts(req),
      );
      if (!data) return this.fail(res, 404, "Quotation not found");
      res.status(200).json({ success: true, data });
    } catch (err) {
      next(err);
    }
  }

  /** Spec keys and a description only belong to a quote without a product (I-16, D-30). */
  private specWithProduct(
    dto: QuotationCostingFields,
    hasProduct: boolean,
  ): QuoteCostingRuleError | null {
    if (!hasProduct || !dto.hasSpec) return null;
    return new QuoteCostingRuleError(
      400,
      "SPEC_WITH_PRODUCT",
      `${SPEC_BODY_KEYS.join(", ")} are accepted only while the quotation has no product`,
    );
  }

  public async create(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const companyId = this.companyOf(req, res);
      if (companyId === null) return;
      let dto: QuotationCreateInputDTO;
      try {
        dto = new QuotationCreateInputDTO(req.body).build();
      } catch (e) {
        return this.invalid(req, next, e, res);
      }
      const conflict = this.specWithProduct(dto, !!dto.productUuid);
      if (conflict) return this.invalid(req, next, conflict, res);

      const refs = await this.dao.resolveReferences(
        companyId,
        dto.customerUuid!,
        dto.productUuid,
      );
      if (!refs.ok) {
        if (refs.missing === "pairing") {
          return this.fail(
            res,
            400,
            "Product does not belong to the selected customer",
          );
        }
        return this.fail(
          res,
          404,
          `${refs.missing === "customer" ? "Customer" : "Product"} not found`,
        );
      }
      const costingRefs = await this.dao.resolveCostingRefs(companyId, {
        modelUuid: dto.modelUuid,
        corrugationUuid: dto.corrugationUuid,
        productionRouteUuid: dto.productionRouteUuid,
        colorUuids: dto.inks?.map((i) => i.colorUuid),
        zoneUuids: dto.proposals?.flatMap((p) =>
          p.deliveryZoneUuid ? [p.deliveryZoneUuid] : [],
        ),
      });
      if (!costingRefs.ok) return this.fail(res, 404, costingRefs.message);
      const salesUserId = await this.resolveSalesUser(
        dto.salesUserUuid,
        companyId,
        res,
      );
      if (salesUserId === false) return;
      const deliveryRows = await this.resolveDeliveries(
        dto.deliveries,
        refs.customerId,
        companyId,
        res,
      );
      if (deliveryRows === false) return;

      const costing = this.costingWriteOf(dto, costingRefs);
      const uuid = uuidv4();
      await this.dao.create(
        {
          uuid,
          companyId,
          number: await this.dao.nextNumber(companyId),
          customerId: refs.customerId,
          productId: refs.productId,
          productDescription: refs.productId ? null : dto.productDescription,
          modelId: refs.productId ? undefined : costingRefs.modelId,
          mandatoryRotation: dto.mandatoryRotation,
          ...dto.spec,
          corrugationId: costingRefs.corrugationId,
          productionRouteId: costingRefs.productionRouteId,
          sheetLength: dto.sheetLength,
          sheetWidth: dto.sheetWidth,
          wastePct: dto.wastePct,
          utilityPct: dto.utilityPct,
          discountPct: dto.discountPct,
          surchargePct: dto.surchargePct,
          quantity: dto.quantity,
          price: dto.price,
          deliveryDate: dto.deliveryDate ?? null,
          salesUserId: salesUserId ?? null,
          notes: dto.notes ?? null,
          status: dto.status,
          createdByUser: req.user?.email ?? null,
        },
        deliveryRows,
        costing,
      );
      res.status(201).json({
        success: true,
        data: await this.dao.getByUuid(
          uuid,
          companyId,
          await this.canViewCosts(req),
        ),
      });
    } catch (err) {
      this.forward(res, next, err);
    }
  }

  /** The inks/proposals a write carries, ids resolved; `undefined` when the body named neither. */
  private costingWriteOf(
    dto: QuotationCostingFields,
    refs: { colorIds: Map<string, number>; zoneIds: Map<string, number> },
  ): CostingWrite | undefined {
    const inks = dto.inks?.map((i) => ({
      colorId: refs.colorIds.get(i.colorUuid.toLowerCase())!,
      coveragePct: i.coveragePct,
    }));
    const proposals = this.proposalWrites(dto, refs.zoneIds);
    return inks === undefined && proposals === undefined
      ? undefined
      : { inks, proposals };
  }

  public async update(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const companyId = this.companyOf(req, res);
      if (companyId === null) return;
      const row = await this.loadRow(req, res, companyId);
      if (!row) return;
      if (row.salesOrderId !== null) {
        return this.fail(
          res,
          409,
          "The quotation already generated an order",
          "QUOTATION_ORDERED",
        );
      }
      let dto: QuotationUpdateInputDTO;
      try {
        dto = new QuotationUpdateInputDTO(req.body).build();
      } catch (e) {
        return this.invalid(req, next, e, res);
      }

      // NoEditarAprobados: an approved quotation only accepts a status change.
      const editsMoreThanStatus =
        dto.hasSpec ||
        [
          dto.customerUuid,
          dto.productUuid,
          dto.quantity,
          dto.price,
          dto.deliveryDate,
          dto.salesUserUuid,
          dto.notes,
          dto.deliveries,
          dto.corrugationUuid,
          dto.productionRouteUuid,
          dto.sheetLength,
          dto.sheetWidth,
          dto.wastePct,
          dto.utilityPct,
          dto.discountPct,
          dto.surchargePct,
          dto.inks,
          dto.proposals,
        ].some((v) => v !== undefined);
      if (row.approvedAt !== null && editsMoreThanStatus) {
        return this.fail(
          res,
          409,
          "An approved quotation cannot be edited",
          "QUOTATION_APPROVED",
        );
      }

      const stored = await this.dao.getByUuid(req.params.uuid, companyId);
      const sameUuid = (a?: string | null, b?: string) =>
        a === undefined || (a ?? "").toLowerCase() === (b ?? "").toLowerCase();
      if (!sameUuid(dto.customerUuid, stored?.customer?.uuid)) {
        return this.fail(res, 400, "Customer cannot be changed");
      }
      // A draft without a product may gain one; a stored product never changes (A1).
      const storedProductUuid = stored?.product?.uuid;
      if (storedProductUuid && !sameUuid(dto.productUuid, storedProductUuid)) {
        return this.fail(res, 400, "Product cannot be changed");
      }
      const gainsProduct = !storedProductUuid && !!dto.productUuid;
      const conflict = this.specWithProduct(
        dto,
        !!storedProductUuid || gainsProduct,
      );
      if (conflict) return this.invalid(req, next, conflict, res);
      if ((stored?.proposals?.length ?? 0) > 0) {
        if (dto.quantity !== undefined || dto.price !== undefined) {
          return this.fail(
            res,
            400,
            "quantity and price are mirrored from the selected proposal",
            "MIRRORED_FIELD",
          );
        }
      }
      const description =
        dto.productDescription !== undefined
          ? dto.productDescription
          : row.productDescription;
      if (!storedProductUuid && !gainsProduct && !description?.trim()) {
        return this.fail(
          res,
          400,
          "A quotation needs a product or a description of the new box",
          "PRODUCT_OR_DESCRIPTION_REQUIRED",
        );
      }

      let productId: number | undefined;
      if (gainsProduct) {
        const linked = await this.dao.resolveReferences(
          companyId,
          stored!.customer!.uuid,
          dto.productUuid,
        );
        if (!linked.ok) {
          return linked.missing === "pairing"
            ? this.fail(
                res,
                400,
                "Product does not belong to the selected customer",
              )
            : this.fail(res, 404, "Product not found");
        }
        productId = linked.productId ?? undefined;
      }
      const costingRefs = await this.dao.resolveCostingRefs(companyId, {
        modelUuid: dto.modelUuid,
        corrugationUuid: dto.corrugationUuid,
        productionRouteUuid: dto.productionRouteUuid,
        colorUuids: dto.inks?.map((i) => i.colorUuid),
        zoneUuids: dto.proposals?.flatMap((p) =>
          p.deliveryZoneUuid ? [p.deliveryZoneUuid] : [],
        ),
      });
      if (!costingRefs.ok) return this.fail(res, 404, costingRefs.message);
      const salesUserId = await this.resolveSalesUser(
        dto.salesUserUuid,
        companyId,
        res,
      );
      if (salesUserId === false) return;
      const deliveryRows = await this.resolveDeliveries(
        dto.deliveries,
        row.customerId,
        companyId,
        res,
      );
      if (deliveryRows === false) return;

      const patch = {
        quantity: dto.quantity,
        price: dto.price,
        deliveryDate: dto.deliveryDate,
        salesUserId,
        notes: dto.notes,
        status: dto.status,
        productId,
        productDescription: dto.productDescription,
        modelId: costingRefs.modelId,
        mandatoryRotation: dto.mandatoryRotation,
        ...dto.spec,
        corrugationId: costingRefs.corrugationId,
        productionRouteId: costingRefs.productionRouteId,
        sheetLength: dto.sheetLength,
        sheetWidth: dto.sheetWidth,
        wastePct: dto.wastePct,
        utilityPct: dto.utilityPct,
        discountPct: dto.discountPct,
        surchargePct: dto.surchargePct,
      };
      const costing = this.costingWriteOf(dto, costingRefs);
      if (
        Object.values(patch).every((v) => v === undefined) &&
        deliveryRows === undefined &&
        costing === undefined
      ) {
        return this.fail(res, 400, "No updatable field was sent");
      }
      // Every save of a costed quote recalculates (I-7); an approved one is read-only.
      await this.dao.update(
        row.id,
        patch,
        deliveryRows !== undefined
          ? { companyId, rows: deliveryRows }
          : undefined,
        row.approvedAt === null ? (costing ?? {}) : undefined,
      );
      // C-8: a rejected quotation cannot stay approved.
      if (dto.status === "rejected" && row.approvedAt !== null) {
        await this.dao.setApproval(row.id, false, null);
      }
      res.status(200).json({
        success: true,
        data: await this.dao.getByUuid(
          req.params.uuid,
          companyId,
          await this.canViewCosts(req),
        ),
      });
    } catch (err) {
      this.forward(res, next, err);
    }
  }

  public async costingPreview(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const companyId = this.companyOf(req, res);
      if (companyId === null) return;
      let dto: QuotationCostingPreviewInputDTO;
      try {
        dto = new QuotationCostingPreviewInputDTO(req.body).build();
      } catch (e) {
        return this.invalid(req, next, e, res);
      }
      const productId = dto.productUuid
        ? await this.dao.productIdByUuid(dto.productUuid, companyId)
        : null;
      if (dto.productUuid && productId === null) {
        return this.fail(res, 404, "Product not found");
      }
      const costingRefs = await this.dao.resolveCostingRefs(companyId, {
        corrugationUuid: dto.corrugationUuid,
        productionRouteUuid: dto.productionRouteUuid,
        colorUuids: dto.inks?.map((i) => i.colorUuid),
        zoneUuids: dto.proposals?.flatMap((p) =>
          p.deliveryZoneUuid ? [p.deliveryZoneUuid] : [],
        ),
      });
      if (!costingRefs.ok) return this.fail(res, 404, costingRefs.message);
      const salesUserId = await this.resolveSalesUser(
        dto.salesUserUuid,
        companyId,
        res,
      );
      if (salesUserId === false) return;

      const proposals: CostingProposalInput[] = this.proposalWrites(
        dto,
        costingRefs.zoneIds,
      )!;
      const outcome = await this.dao.preview(companyId, {
        productId,
        corrugationId: costingRefs.corrugationId ?? undefined,
        productionRouteId: costingRefs.productionRouteId ?? undefined,
        sheetLength: dto.sheetLength ?? undefined,
        sheetWidth: dto.sheetWidth ?? undefined,
        wastePct: dto.wastePct,
        utilityPct: dto.utilityPct,
        discountPct: dto.discountPct,
        surchargePct: dto.surchargePct,
        salesUserId: salesUserId ?? null,
        inks: dto.inks?.map((i) => ({
          colorId: costingRefs.colorIds.get(i.colorUuid.toLowerCase())!,
          coveragePct: i.coveragePct,
        })),
        proposals,
      });
      const includeCosts = await this.canViewCosts(req);
      const selected = dto.proposals!.some((p) => p.isSelected)
        ? dto.proposals!.findIndex((p) => p.isSelected)
        : 0;
      res.status(200).json({
        success: true,
        data: {
          tariffDate: outcome.tariffDate,
          boxesPerSheet: outcome.boxesPerSheet,
          proposals: outcome.results.map((result, index) => {
            const input = dto.proposals![index];
            const zone = outcome.zones.find(
              (z) => z.id === proposals[index].deliveryZoneId,
            );
            return proposalView(
              {
                quantity: input.quantity,
                freightType: input.freightType,
                deliveryZone: zone
                  ? { uuid: zone.uuid, name: zone.code }
                  : null,
                truckType: input.truckType,
                truckSharePct: input.truckSharePct,
                unitCost: result.unitCost,
                suggestedPrice: result.suggestedPrice,
                typedPrice: input.typedPrice ?? null,
                isSelected: index === selected,
                snapshot: result.snapshot,
              },
              includeCosts,
            );
          }),
        },
      });
    } catch (err) {
      this.forward(res, next, err);
    }
  }

  /**
   * `POST /:uuid/product` (A1, D-26/D-27): creates the unapproved product from
   * the quote's own spec through the existing product create — the product
   * controller's `create` is invoked with a body built from the quote, so its
   * validation, company scoping and box-weight rule apply unchanged — and
   * links it. Its answer is passed through when it is not a 201; a request
   * that answers >= 400 rolls the whole request back, product included (D-32).
   */
  public async createProduct(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const companyId = this.companyOf(req, res);
      if (companyId === null) return;
      let dto: QuotationCreateProductInputDTO;
      try {
        dto = new QuotationCreateProductInputDTO(req.body).build();
      } catch (e) {
        return this.invalid(req, next, e, res);
      }
      const row = await this.loadRow(req, res, companyId);
      if (!row) return;
      if (row.salesOrderId !== null) {
        return this.fail(
          res,
          409,
          "The quotation already generated an order",
          "QUOTATION_ORDERED",
        );
      }
      if (row.productId !== null) {
        return this.fail(
          res,
          409,
          "The quotation already has a product",
          "QUOTATION_HAS_PRODUCT",
        );
      }
      const stored = await this.dao.getByUuid(req.params.uuid, companyId);
      const source = await this.dao.getProductSource(row.id);
      const body = this.productBodyOf(row, stored!, source, dto, companyId);

      await this.dao.lockForProductLink(row.id);
      const created = await this.runProductCreate(req, body);
      if (created.error !== null) return next(created.error);
      if (created.status !== 201) {
        return void res.status(created.status).json(created.body);
      }
      const products = new ProductDAO();
      const productId = await products.getIdByUuid(
        (created.body as { data: { uuid: string } }).data.uuid,
        companyId,
      );
      await this.dao.setProduct(row.id, productId!);
      res.status(201).json({
        success: true,
        data: await this.dao.getByUuid(
          req.params.uuid,
          companyId,
          await this.canViewCosts(req),
        ),
      });
    } catch (err) {
      this.forward(res, next, err);
    }
  }

  private productBodyOf(
    row: IQuotationRow,
    stored: IQuotation,
    source: Awaited<ReturnType<QuotationDAO["getProductSource"]>>,
    dto: QuotationCreateProductInputDTO,
    companyId: number,
  ): Record<string, unknown> {
    const body: Record<string, unknown> = {
      companyId,
      code: dto.code,
      customerId: source.customerUuid,
      description: row.productDescription,
      colorCount: source.inkCount,
      mandatoryRotation: row.mandatoryRotation,
      sheetLength: row.sheetLength,
      sheetWidth: row.sheetWidth,
      ...(dto.clientCode ? { clientCode: dto.clientCode } : {}),
      ...(source.modelUuid ? { modelUuid: source.modelUuid } : {}),
      ...(source.corrugationUuid
        ? { corrugationUuid: source.corrugationUuid }
        : {}),
      ...(source.productionRouteUuid
        ? { productionRouteUuid: source.productionRouteUuid }
        : {}),
    };
    const spec = stored.spec as unknown as Record<string, unknown>;
    for (const key of [
      ...QUOTATION_SPEC_NUMBER_KEYS,
      ...QUOTATION_SPEC_TEXT_KEYS,
    ]) {
      if (spec[key] !== null && spec[key] !== undefined) body[key] = spec[key];
    }
    for (const key of ["sheetLength", "sheetWidth"]) {
      if (body[key] === null || body[key] === undefined) delete body[key];
    }
    return body;
  }

  /** Runs the product controller's `create` against a captured response, so the caller decides what to answer. */
  private async runProductCreate(
    req: Request,
    body: Record<string, unknown>,
  ): Promise<{ status: number; body: unknown; error: unknown }> {
    const captured = {
      status: 200,
      body: undefined as unknown,
      error: null as unknown,
    };
    const response = {
      status(code: number) {
        captured.status = code;
        return response;
      },
      json(payload: unknown) {
        captured.body = payload;
        return response;
      },
    };
    const subRequest = Object.create(req, {
      body: { value: body },
    }) as Request;
    await new ProductController().create(
      subRequest,
      response as unknown as Response,
      (err?: unknown) => {
        captured.error = err ?? null;
      },
    );
    return captured;
  }

  public async setApproval(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const companyId = this.companyOf(req, res);
      if (companyId === null) return;
      let dto: QuotationApprovalInputDTO;
      try {
        dto = new QuotationApprovalInputDTO(req.body).build();
      } catch (e) {
        return this.invalid(req, next, e);
      }
      const row = await this.loadRow(req, res, companyId);
      if (!row) return;
      if (row.salesOrderId !== null) {
        return this.fail(
          res,
          409,
          "The quotation already generated an order",
          "QUOTATION_ORDERED",
        );
      }
      if (dto.approved && row.status === "rejected") {
        return this.fail(
          res,
          409,
          "A rejected quotation cannot be approved",
          "QUOTATION_REJECTED",
        );
      }
      // Re-approving keeps the original stamp; only a state change writes.
      if (dto.approved !== (row.approvedAt !== null)) {
        await this.dao.setApproval(
          row.id,
          dto.approved,
          req.user?.email ?? null,
        );
      }
      res.status(200).json({
        success: true,
        data: await this.dao.getByUuid(req.params.uuid, companyId),
      });
    } catch (err) {
      next(err);
    }
  }

  public async delete(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const companyId = this.companyOf(req, res);
      if (companyId === null) return;
      const row = await this.loadRow(req, res, companyId);
      if (!row) return;
      if (row.salesOrderId !== null) {
        return this.fail(
          res,
          409,
          "The quotation already generated an order",
          "QUOTATION_ORDERED",
        );
      }
      await this.dao.delete(row.id);
      res
        .status(200)
        .json({ success: true, message: "Quotation deleted successfully" });
    } catch (err) {
      next(err);
    }
  }

  /**
   * D-81: the same DAO function the approval endpoints call, acting as the
   * requesting user and only for approvals whose permission they hold. A
   * credit-limit override is never written; whatever stays unapproved is
   * reported by the generation guard as the existing warning.
   */
  private async autoApprove(
    req: Request,
    salesOrderId: number,
    salesOrderUuid: string,
    companyId: number,
    warnings: string[],
  ): Promise<void> {
    const user = req.user;
    if (!user) return;
    const order = await this.salesOrders.getByUuid(salesOrderUuid, companyId);
    if (!order) return;
    const done = {
      commercial: order.commerciallyApproved,
      financial: order.financiallyApproved,
    };
    for (const machine of ORDER_APPROVAL_MACHINES) {
      if (done[machine]) continue;
      const code = orderApprovalPermissionCode(machine)!;
      if (!(await RbacService.userHasPermission(user.userId, user.role, code)))
        continue;
      try {
        await setAuditAction("sales_order.approval");
        await this.salesOrders.setApproval(
          salesOrderId,
          machine,
          "approve",
          user.email ?? "unknown",
        );
      } catch (e) {
        warnings.push(
          `APPROVAL_FAILED: ${machine}: ${e instanceof Error ? e.message : "unknown error"}`,
        );
      }
    }
  }

  /**
   * D-77: one row per delivery of the sales order (resolved quantity, date);
   * one row (whole quantity, earliest date) under `oneOrderPerSalesOrder`;
   * the quotation's own quantity/date when there are no deliveries.
   */
  private async promisedQuantities(
    salesOrderUuid: string,
    companyId: number,
    fallback: { quantity: number; deliveryDate: string | null },
  ): Promise<IPromisedQuantity[]> {
    const order = await this.salesOrders.getByUuid(salesOrderUuid, companyId);
    const deliveries = order?.deliveries ?? [];
    if (!order || deliveries.length === 0) return [fallback];
    const iso = (d: Date) => new Date(d).toISOString();
    if ((await this.generation.loadConfig(companyId)).oneOrderPerSalesOrder) {
      const first = OrderDeliveryService.earliest(deliveries)!;
      return [
        {
          quantity: order.quantity ?? fallback.quantity,
          deliveryDate: iso(first.deliveryDate),
        },
      ];
    }
    return deliveries.map((d) => ({
      quantity: d.quantity,
      deliveryDate: iso(d.deliveryDate),
    }));
  }

  /**
   * D-27: step 1 (sales order + quotation link) is one transaction; step 2
   * (`ProductionOrderGenerationService.generate`, which owns its own) runs
   * after it. A step-2 failure answers 201 with `warnings` and leaves the
   * quotation `ordered`; calling again re-runs ONLY step 2.
   */
  public async generateOrder(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const companyId = this.companyOf(req, res);
      if (companyId === null) return;
      let dto: QuotationGenerateOrderInputDTO;
      try {
        dto = new QuotationGenerateOrderInputDTO(req.body).build();
      } catch (e) {
        return this.invalid(req, next, e);
      }
      const row = await this.loadRow(req, res, companyId);
      if (!row) return;
      if (row.productId === null) {
        return this.fail(
          res,
          409,
          "The quotation has no product yet: create it first (POST /quotations/:uuid/product)",
          "QUOTATION_WITHOUT_PRODUCT",
        );
      }

      let salesOrderId: number;
      let salesOrderUuid: string;
      let salesOrderNumber: string;

      if (row.salesOrderId !== null) {
        const existing = await this.dao.getLinkedOrderState(row.salesOrderId);
        if (!existing || existing.hasProductionOrders) {
          return this.fail(
            res,
            409,
            "The quotation already generated an order",
            "QUOTATION_ORDERED",
          );
        }
        salesOrderId = row.salesOrderId;
        salesOrderUuid = existing.uuid;
        salesOrderNumber = existing.number;
      } else {
        if (row.status === "rejected") {
          return this.fail(
            res,
            409,
            "A rejected quotation cannot generate an order",
            "QUOTATION_REJECTED",
          );
        }
        const customerSalesPersonId = await this.dao.getCustomerSalesPersonId(
          row.customerId,
          companyId,
        );

        let deliveryLocationId: number | undefined;
        if (dto.deliveryLocationUuid) {
          const location = await this.dao.resolveDeliveryLocation(
            dto.deliveryLocationUuid,
            companyId,
          );
          if (!location)
            return this.fail(res, 404, "Delivery location not found");
          if (location.customerId !== row.customerId) {
            return this.fail(
              res,
              400,
              "Delivery location does not belong to the selected customer",
            );
          }
          deliveryLocationId = location.id;
        }

        await setAuditAction("quotation.generate-order");
        const created = await this.salesOrders.create(
          {
            companyId,
            customerId: row.customerId,
            productId: row.productId,
            quantity: row.quantity,
            price: row.price,
            deliveryDate: (dto.deliveryDate ?? row.deliveryDate) as Date | null,
            purchaseOrder: dto.purchaseOrder,
            salesUserId: row.salesUserId ?? customerSalesPersonId,
            quotationId: row.id,
            deliveryRows: await this.deliveries.rowsOf({
              column: "quotationId",
              id: row.id,
            }),
            createdByUsername: req.user?.email ?? null,
            orderDataInput:
              deliveryLocationId !== undefined ? { deliveryLocationId } : {},
          },
          async (trx, order) => {
            const linked = await trx("quotations")
              .where({ id: row.id })
              .whereNull("salesOrderId")
              .update({
                salesOrderId: order.id,
                status: "accepted",
                updatedAt: trx.fn.now(),
              });
            if (linked === 0)
              throw new Error("Quotation was ordered concurrently");
          },
        );
        salesOrderId = created.id!;
        salesOrderUuid = created.uuid!;
        salesOrderNumber = created.number!;
      }

      const warnings: string[] = [];
      await this.autoApprove(
        req,
        salesOrderId,
        salesOrderUuid,
        companyId,
        warnings,
      );
      await setAuditAction("quotation.generate-order");

      const quotation = await this.dao.getByUuid(
        req.params.uuid,
        companyId,
        await this.canViewCosts(req),
      );
      const delivery = dto.deliveryDate ?? row.deliveryDate;
      let productionOrders: IGenerateOrderResult["productionOrders"] = [];
      try {
        const outcome = await this.generation.generate({
          salesOrderUuid,
          promisedQuantities: await this.promisedQuantities(
            salesOrderUuid,
            companyId,
            {
              quantity: row.quantity,
              deliveryDate: delivery ? new Date(delivery).toISOString() : null,
            },
          ),
          force: false,
          username: req.user?.email ?? "unknown",
          companyScope: companyId,
        });
        if (outcome.ok) {
          productionOrders = outcome.generated.map((o) => ({
            uuid: o.uuid!,
            number: o.number!,
          }));
          warnings.push(...outcome.warnings);
        } else if (outcome.kind === "guard") {
          warnings.push(`${outcome.reason.code}: ${outcome.reason.message}`);
        } else if (outcome.kind === "invalid") {
          warnings.push(...outcome.problems.map((p) => `ORDER_INVALID: ${p}`));
        } else {
          warnings.push("SALES_ORDER_NOT_FOUND: Sales order not found");
        }
      } catch (e) {
        warnings.push(
          `GENERATION_FAILED: ${e instanceof Error ? e.message : "unknown error"}`,
        );
      }

      const result: IGenerateOrderResult = {
        quotation: quotation!,
        salesOrder: { uuid: salesOrderUuid, number: salesOrderNumber },
        productionOrders,
        warnings,
      };
      res.status(201).json({ success: true, data: result });
    } catch (err) {
      next(err);
    }
  }
}
