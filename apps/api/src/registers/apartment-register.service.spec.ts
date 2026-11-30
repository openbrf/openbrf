import type { TransferReportBasis } from "../generated/prisma/client";
import { describe, expect, it, vi } from "vite-plus/test";

import type { AuditLogService } from "../audit/audit-log.service";
import type { FieldEncryptionService } from "../crypto/field-encryption.service";
import type { PrismaService } from "../database/prisma.service";
import { ApartmentRegisterService } from "./apartment-register.service";
import type { RegisterReportMailerService } from "./register-report-mailer.service";

/**
 * The order a save takes its rows' locks in.
 *
 * Asserted against a stand-in for the transaction because a deadlock needs two
 * saves to overlap at the instant each holds one lock, which a test cannot
 * arrange on a shared database without sleeping. What can be asserted is the
 * cause: two saves that take the same rows in different orders can each wait
 * for the other, and ones that take them in one order cannot.
 */

const NONE = {
  roomCount: null,
  otherSpaces: null,
  livingArea: null,
  economicPlanRegisteredOn: null,
};

/** A service whose transaction reports each apartment it locks. */
function serviceLocking(
  locked: string[],
  written: string[] = [],
): ApartmentRegisterService {
  const tx = {
    $queryRaw: vi.fn((_strings: TemplateStringsArray, id: string) => {
      locked.push(id);
      return Promise.resolve([{}]);
    }),
    apartment: {
      findUnique: vi.fn(() =>
        Promise.resolve({
          ...NONE,
          participationShare: null,
          initialShareCapital: null,
        }),
      ),
      update: vi.fn((args: { where: { id: string } }) => {
        written.push(args.where.id);
        return Promise.resolve({});
      }),
    },
  };
  const prisma = {
    $transaction: (work: (client: typeof tx) => Promise<unknown>) => work(tx),
  };
  const audit = { record: vi.fn(() => Promise.resolve()) };
  return new ApartmentRegisterService(
    prisma as unknown as PrismaService,
    {} as FieldEncryptionService,
    audit as unknown as AuditLogService,
    {} as RegisterReportMailerService,
  );
}

describe("ApartmentRegisterService.recordApartmentParticulars", () => {
  it("locks the apartments in the order of their ids, whatever order the client sent", async () => {
    const forward: string[] = [];
    const backward: string[] = [];
    const rows = ["apartment-b", "apartment-c", "apartment-a"].map((id) => ({
      apartmentId: id,
      ...NONE,
      roomCount: 3,
      expected: NONE,
    }));

    await serviceLocking(forward).recordApartmentParticulars({
      actorPersonId: "person-1",
      apartments: rows,
    });
    await serviceLocking(backward).recordApartmentParticulars({
      actorPersonId: "person-1",
      apartments: [...rows].reverse(),
    });

    expect(forward).toEqual(["apartment-a", "apartment-b", "apartment-c"]);
    expect(backward).toEqual(forward);
  });
});

describe("ApartmentRegisterService.recordApartmentShares", () => {
  it("locks and writes the apartments in the order of their ids, whatever order the client sent", async () => {
    const lockedForward: string[] = [];
    const lockedBackward: string[] = [];
    const forward: string[] = [];
    const backward: string[] = [];
    const rows = ["apartment-b", "apartment-c", "apartment-a"].map((id) => ({
      apartmentId: id,
      participationShare: "0.05",
      initialShareCapital: "1000.00",
      expected: { participationShare: null, initialShareCapital: null },
    }));

    await serviceLocking(lockedForward, forward).recordApartmentShares({
      actorPersonId: "person-1",
      apartments: rows,
    });
    await serviceLocking(lockedBackward, backward).recordApartmentShares({
      actorPersonId: "person-1",
      apartments: [...rows].reverse(),
    });

    expect(lockedForward).toEqual([
      "apartment-a",
      "apartment-b",
      "apartment-c",
    ]);
    expect(lockedBackward).toEqual(lockedForward);
    expect(forward).toEqual(lockedForward);
    expect(backward).toEqual(lockedForward);
  });
});

/**
 * The case of 3 kap. 3 § a transfer is recorded under comes from a request.
 * The schema in front of the controller refuses a value outside the enum, so
 * the service is exercised below it: what is asserted is that the service
 * refuses such a value itself, before it opens a transaction, writes the audit
 * log or enters a duty in the ledger. A lookup table indexed by the basis
 * answered `constructor` and `toString` with a function of `Object.prototype`
 * and went on to write.
 */
describe("ApartmentRegisterService.recordReportBasis", () => {
  const transfer = {
    id: "transfer-1",
    apartmentId: "apartment-1",
    kind: "TRANSFER",
    reportBasis: null,
    transferredOn: new Date("2026-03-02T00:00:00.000Z"),
    membershipDecidedOn: null,
  };

  function serviceRecording() {
    const create = vi.fn((args: { data: { triggeredOn: Date } }) =>
      Promise.resolve({
        id: "obligation-1",
        kind: "TRANSFER",
        apartmentId: transfer.apartmentId,
        transferId: transfer.id,
        terminationId: null,
        reversalId: null,
        triggeredOn: args.data.triggeredOn,
        dueOn: new Date("2026-03-16T00:00:00.000Z"),
      }),
    );
    const tx = {
      transfer: {
        updateMany: vi.fn(() => Promise.resolve({ count: 1 })),
        findUniqueOrThrow: vi.fn(() =>
          Promise.resolve({
            ...transfer,
            reportBasis: "ALREADY_MEMBER",
            price: null,
            agreementReference: null,
            agreementDocumentPath: null,
            fromPerson: null,
            toPerson: { firstName: "Test", lastName: "Person" },
          }),
        ),
      },
      registerReportObligation: { create },
    };
    const transaction = vi.fn((work: (client: typeof tx) => Promise<unknown>) =>
      work(tx),
    );
    const record = vi.fn(() => Promise.resolve());
    const enqueueNotice = vi.fn(() => Promise.resolve());
    const findUnique = vi.fn(() => Promise.resolve(transfer));
    const service = new ApartmentRegisterService(
      {
        transfer: { findUnique },
        $transaction: transaction,
      } as unknown as PrismaService,
      {} as FieldEncryptionService,
      { record } as unknown as AuditLogService,
      { enqueueNotice } as unknown as RegisterReportMailerService,
    );
    return { service, transaction, record, create, enqueueNotice };
  }

  it.each(["constructor", "toString", "valueOf", "hasOwnProperty"])(
    "refuses %s, a property of every object, before anything is written",
    async (basis) => {
      const { service, transaction, record } = serviceRecording();

      await expect(
        service.recordReportBasis({
          actorPersonId: "person-1",
          transferId: transfer.id,
          basis: basis as unknown as TransferReportBasis,
        }),
      ).rejects.toThrow(`${basis} is not a case of 3 kap. 3 §.`);

      expect(transaction).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    },
  );

  it("opens the window on the day of the transfer for a case that has no decision", async () => {
    const { service, create, enqueueNotice } = serviceRecording();

    const recorded = await service.recordReportBasis({
      actorPersonId: "person-1",
      transferId: transfer.id,
      basis: "ALREADY_MEMBER",
    });

    expect(recorded.reportBasis).toBe("ALREADY_MEMBER");
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0].data.triggeredOn).toEqual(
      new Date("2026-03-02T00:00:00.000Z"),
    );
    expect(enqueueNotice).toHaveBeenCalledWith("obligation-1");
  });
});
