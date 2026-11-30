import { Injectable, Logger } from "@nestjs/common";
import { formatDateColumn, formatLocalDay, localDayOf } from "@openbrf/shared";

import { AuditLogService } from "../audit/audit-log.service";
import { FieldEncryptionService } from "../crypto/field-encryption.service";
import { PrismaService } from "../database/prisma.service";
import type {
  LandTenure,
  Prisma,
  RegisterReportKind,
  TerminationKind,
  TransferKind,
  TransferReportBasis,
  TransferReversalKind,
} from "../generated/prisma/client";
import { DomainError } from "../http/domain-error";
import { failureName } from "../logging/failure";
import { APARTMENT_REGISTER_ORDER } from "./apartment-order";
import { residencyHeldOn } from "./held-on";
import { RegisterReportMailerService } from "./register-report-mailer.service";
import { reportDueOn } from "./report-deadline";
import { statutoryDate } from "./statutory-date";

/**
 * The statutory apartment register (lagenhetsforteckning), BRL 9 kap.
 *
 * A different document from the member register, with a different field list
 * and a different access rule, and the two must never be blended:
 *
 *   apartment designation, room count, other spaces, living area, the
 *   registration date of the economic plan the apartment was granted under,
 *   holder including personal identity number, initial share capital,
 *   participation share, liens with their note dates,
 *   transfers with their agreement references and membership decision dates,
 *   terminations with the ground and the day they took effect
 *
 * The member register is public on request. This one is confidential: the board
 * may read it, and a tenant-owner may read their own entry and nobody else's.
 * That is why this service, its controller and its screen are separate from the
 * member register's rather than one view with a flag - a flag is a thing that
 * can be wrong, and the wrong value here publishes personal identity numbers.
 *
 * The personal identity number is masked by default even here, and disclosed
 * only when the caller asks for the full statutory document. The board's copy
 * carries every holder's; a tenant-owner's own copy carries theirs alone, since
 * an apartment lists its co-holders and its previous holders too and none of
 * those numbers is theirs to read. The disclosure is written to the audit log
 * naming every person it covered, because "who has seen these identity numbers"
 * is the question the log exists to answer.
 *
 * This service also writes the obligation ledger, which is not part of this
 * register: it is the association's record of the deadlines the cooperative
 * housing register imposes. It is written here because a deadline and the
 * register event it runs from have to be one transaction, and this is where
 * those events are recorded. RegisterReportObligation in schema.prisma carries
 * the model's own account of itself.
 */

export type ApartmentRegisterErrorReason =
  | "apartment-not-found"
  | "lien-not-found"
  | "lien-already-released"
  | "lien-released-before-noted"
  | "transfer-not-found"
  | "membership-decision-already-recorded"
  | "membership-decision-on-a-grant"
  | "report-basis-already-recorded"
  | "report-basis-on-a-grant"
  | "membership-decision-required"
  | "membership-decision-not-in-this-case"
  | "transfer-reversal-already-recorded"
  | "transfer-reversal-on-a-grant"
  | "property-fields-need-other-tenure"
  | "date-not-a-calendar-date"
  | "date-in-the-future"
  | "association-not-set-up"
  | "participation-share-not-a-number"
  | "initial-share-capital-not-a-sum"
  | "room-count-not-a-count"
  | "living-area-not-an-area"
  | "apartment-listed-twice"
  | "apartment-particulars-changed"
  | "apartment-shares-changed";

/**
 * Which reasons are a conflict rather than an absence, and which a bad request.
 *
 * Stated as a map rather than as a chain of ternaries: a reason added without a
 * status here is a compile error, where a fall-through default would silently
 * answer 404 to a refusal that is nothing of the kind.
 */
const ERROR_STATUS = {
  "apartment-not-found": 404,
  "lien-not-found": 404,
  "lien-already-released": 409,
  "lien-released-before-noted": 409,
  "transfer-not-found": 404,
  "membership-decision-already-recorded": 409,
  "membership-decision-on-a-grant": 409,
  "report-basis-already-recorded": 409,
  "report-basis-on-a-grant": 409,
  "membership-decision-required": 400,
  "membership-decision-not-in-this-case": 400,
  "transfer-reversal-already-recorded": 409,
  "transfer-reversal-on-a-grant": 409,
  "property-fields-need-other-tenure": 400,
  "date-not-a-calendar-date": 400,
  "date-in-the-future": 400,
  "association-not-set-up": 409,
  "participation-share-not-a-number": 400,
  "initial-share-capital-not-a-sum": 400,
  "room-count-not-a-count": 400,
  "living-area-not-an-area": 400,
  "apartment-listed-twice": 400,
  "apartment-particulars-changed": 409,
  "apartment-shares-changed": 409,
} as const satisfies Record<ApartmentRegisterErrorReason, number>;

export class ApartmentRegisterError extends DomainError {
  override readonly status: number;
  override readonly reason: ApartmentRegisterErrorReason;

  constructor(message: string, reason: ApartmentRegisterErrorReason) {
    super(message);
    this.reason = reason;
    this.status = ERROR_STATUS[reason];
  }
}

/** A personal identity number is masked unless the extract disclosed it. */
export type RegisterIdentityNumber =
  | { state: "masked"; hasValue: boolean }
  | { state: "visible"; value: string | null };

export interface ApartmentRegisterHolder {
  personId: string;
  name: string;
  protectedPersonalData: boolean;
  personalIdentityNumber: RegisterIdentityNumber;
  heldFrom: string;
  /** Null while the tenant-ownership is still held. */
  heldUntil: string | null;
}

export interface ApartmentRegisterLien {
  id: string;
  creditor: string;
  /** Statutory date of record (anteckningsdag). */
  notedOn: string;
  releasedOn: string | null;
  amount: string | null;
}

export interface ApartmentRegisterTransfer {
  id: string;
  /**
   * Whether this is an upplatelse (BRL 4 kap.) or an overgang (6 kap.), or null
   * on a row written before the register recorded which.
   *
   * On the view because the two are reported to the cooperative housing
   * register under different paragraphs and only one of them takes a membership
   * decision. A screen that could not tell them apart would offer to record a
   * date the server refuses.
   */
  kind: "GRANT" | "TRANSFER" | null;
  transferredOn: string;
  /**
   * The day the association decided on the acquirer's membership, which is the
   * day the cooperative housing register's two-week reporting window opens
   * (Lag (2026:484) 3 kap. 3 § andra stycket).
   *
   * Null where there was no such decision to date - a transfer to a sitting
   * member, or to an acquirer outside the membership requirement, which the
   * same paragraph runs from the transfer instead - and null on a transfer
   * recorded before the column existed. The extract does not distinguish the
   * two: nothing in the register can, which is why the date is recorded when
   * the decision is taken rather than derived afterwards.
   */
  membershipDecidedOn: string | null;
  /**
   * Which case of Lag (2026:484) 3 kap. 3 § this overgang falls in, and null
   * where the board has not stated it.
   *
   * On the view because it is what separates the two meanings a null
   * `membershipDecidedOn` used to carry: a decision the board has not minuted
   * yet, and a case that has no decision to minute. The screen needs both - one
   * asks for a date and the other must not - and so does the reader of a printed
   * extract, since the day the reporting window opened is different in each.
   */
  reportBasis: TransferReportBasis | null;
  /** Null for the first grant of a tenant-ownership (upplatelse). */
  fromName: string | null;
  toName: string;
  price: string | null;
  /**
   * The board's reference to the agreement, or the uploaded document's path.
   * Required of every transfer recorded from now on, and null only for a row
   * written before the constraint that says so
   * (20260828170000_transfer_agreement_reference_required). The extract names
   * such a row as having no reference rather than printing an empty space.
   */
  agreementReference: string | null;
}

/**
 * A tenant-ownership that has ceased to exist (upphorande).
 *
 * On the extract because the register has to say that an apartment no longer
 * carries a tenant-ownership: an entry listing holders and transfers, with
 * nothing saying the right itself ended, reads as though it were still held.
 */
export interface ApartmentRegisterTermination {
  id: string;
  kind: TerminationKind;
  /** The day it ceased, and the day the statutory two weeks start running. */
  tookEffectOn: string;
  reference: string;
}

/**
 * A registered overlatelse that has been havd or has gone back to the seller.
 *
 * On the extract beside the transfer it undoes rather than in place of it. Both
 * happened: the overlatelse was recorded and reported, and it went back
 * afterwards, and an entry showing only one of the two states something that is
 * not the case.
 */
export interface ApartmentRegisterTransferReversal {
  id: string;
  /** The transfer this undoes, so a reader can find it in the list above. */
  transferId: string;
  kind: TransferReversalKind;
  /** The day the overlatelse was havd or went back to the seller. */
  reversedOn: string;
  /** The notice, agreement or minute the board recorded. */
  reference: string;
}

export interface ApartmentRegisterRow {
  apartmentId: string;
  /** Address and apartment number together, as the register designates it. */
  designation: string;
  number: string;
  addressLabel: string;
  /**
   * The apartment's particulars, BRL 9 kap. 10 § forsta stycket 1 and 2, each
   * null where the board has not recorded it. On the holder's own extract as
   * well as the board's, because 9 kap. 11 § makes that extract cover every
   * field 10 § lists.
   */
  roomCount: number | null;
  otherSpaces: string | null;
  /** Square metres, one decimal. Not a 10 § field; see `Apartment.livingArea`. */
  livingArea: string | null;
  economicPlanRegisteredOn: string | null;
  initialShareCapital: string | null;
  participationShare: string | null;
  holders: ApartmentRegisterHolder[];
  liens: ApartmentRegisterLien[];
  transfers: ApartmentRegisterTransfer[];
  transferReversals: ApartmentRegisterTransferReversal[];
  terminations: ApartmentRegisterTermination[];
}

export interface ApartmentRegisterExtract {
  housingCooperative: {
    name: string;
    organizationNumber: string | null;
    /**
     * The property's designation with Lantmateriet, from the association's own
     * authoritative record of it and never from the published broker prose.
     *
     * On this extract and not on the member register's: the designation names
     * the property the apartments are in, which is apartment register content.
     */
    propertyDesignation: string | null;
    /**
     * On what footing the association's buildings stand on their land, and null
     * where the board has not recorded it.
     *
     * Beside the designation because Forordning (2026:898) 2 kap. 4 § andra
     * stycket makes the designation conditional on this answer: it is reported
     * with the two fields below, in place of the lagfarts- och
     * tomtrattsinnehav, where the buildings stand on land the association
     * neither owns nor holds with tomtratt. An extract stating a designation
     * without saying which case it is in leaves the reader unable to tell
     * whether it is the reportable one.
     */
    landTenure: LandTenure | null;
    /** Reported only where `landTenure` is OTHER. Null otherwise. */
    taxAssessmentUnitNumber: string | null;
    /** Reported only where `landTenure` is OTHER. Null otherwise. */
    propertyType: string | null;
  };
  generatedOn: string;
  /** Whether this copy carries the holders' personal identity numbers. */
  identityNumbersIncluded: boolean;
  /** Whether the caller is reading the whole register or their own entry. */
  audience: "board" | "holder";
  rows: ApartmentRegisterRow[];
}

export interface ApartmentRegisterQuery {
  actorPersonId: string;
  audience: "board" | "holder";
  /** Null reads every apartment the audience is entitled to. */
  apartmentId: string | null;
  includeIdentityNumbers: boolean;
  /**
   * Why the identity numbers were asked for, as the caller stated it. Written
   * into the audit entry: "who saw these numbers" is only half the question a
   * data protection officer asks afterwards.
   */
  reason?: string | null;
}

@Injectable()
export class ApartmentRegisterService {
  private readonly logger = new Logger(ApartmentRegisterService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: FieldEncryptionService,
    private readonly audit: AuditLogService,
    private readonly notices: RegisterReportMailerService,
  ) {}

  /**
   * Produces the extract and logs it.
   *
   * The read and its audit entry share a transaction, so a copy of the register
   * cannot leave the building without the log saying so. When the copy carries
   * identity numbers, the entry names every person whose number it disclosed:
   * a count would not answer the only question worth asking afterwards.
   */
  async extract(
    query: ApartmentRegisterQuery,
    now: Date = new Date(),
  ): Promise<ApartmentRegisterExtract> {
    const apartmentIds = await this.scopeFor(query);

    return this.audit.withAuditedRead<ApartmentRegisterExtract>(
      {
        action: "APARTMENT_REGISTER_EXTRACT_GENERATED",
        channel: "WEB",
        actorPersonId: query.actorPersonId,
        context: {
          audience: query.audience,
          apartmentIds,
          identityNumbers: query.includeIdentityNumbers,
        },
      },
      async (tx) => {
        const extract = await this.build(tx, query, apartmentIds, now);

        if (query.includeIdentityNumbers) {
          const disclosed = extract.rows.flatMap((row) =>
            row.holders
              .filter(
                (holder) =>
                  holder.personalIdentityNumber.state === "visible" &&
                  holder.personalIdentityNumber.value !== null,
              )
              .map((holder) => holder.personId),
          );
          const protectedPersons = extract.rows.flatMap((row) =>
            row.holders
              .filter((holder) => holder.protectedPersonalData)
              .map((holder) => holder.personId),
          );

          const reason = (query.reason ?? "").trim();
          await this.audit.record(
            {
              action: "PROTECTED_DATA_REVEALED",
              channel: "WEB",
              actorPersonId: query.actorPersonId,
              targetKind: "apartmentRegister",
              context: {
                fields: ["personalIdentityNumber"],
                via: "apartment-register-extract",
                personIds: [...new Set(disclosed)],
                protectedPersonIds: [...new Set(protectedPersons)],
                // Stated or not, the entry says which: an absent reason is a
                // fact about the disclosure rather than a missing field.
                reason: reason === "" ? null : reason,
              },
            },
            tx,
          );
        }

        return extract;
      },
    );
  }

  /**
   * The board records a lien note (pantnotering) against an apartment.
   *
   * The write and its audit entry share a transaction, exactly as every read of
   * this register does. The log covers changes as well as accesses, and a lien
   * noted against an apartment with nothing saying who noted it would leave the
   * board unable to answer for a statutory date of record.
   *
   * The date is refused when it is not on the calendar or has not arrived yet:
   * a pledge the association has not been told of has no date of record, and
   * the row is not corrected once written.
   */
  async addLien(input: {
    actorPersonId: string;
    apartmentId: string;
    creditor: string;
    notedOn: string;
    amount?: string | null;
    now?: Date;
  }): Promise<ApartmentRegisterLien> {
    const apartment = await this.prisma.apartment.findUnique({
      where: { id: input.apartmentId },
      select: { id: true },
    });
    if (apartment === null) {
      throw new ApartmentRegisterError(
        "No such apartment.",
        "apartment-not-found",
      );
    }

    const notedOn = statutoryDateColumn(input.notedOn, input.now ?? new Date());

    return this.prisma.$transaction(async (tx) => {
      const lien = await tx.lienNote.create({
        data: {
          apartmentId: input.apartmentId,
          creditor: input.creditor,
          notedOn,
          amount:
            input.amount === undefined || input.amount === null
              ? null
              : input.amount,
        },
      });

      await this.audit.record(
        {
          action: "APARTMENT_REGISTER_LIEN_NOTED",
          channel: "WEB",
          actorPersonId: input.actorPersonId,
          targetKind: "lienNote",
          targetId: lien.id,
          context: {
            apartmentId: input.apartmentId,
            creditor: input.creditor,
            notedOn: formatDateColumn(lien.notedOn),
          },
        },
        tx,
      );

      return toLien(lien);
    });
  }

  /**
   * Releases a lien note.
   *
   * Released rather than removed: the runtime role holds no DELETE on this
   * table, and a lien that was once recorded is part of the apartment's history
   * whether or not it still binds.
   *
   * A note that already carries a release date is refused rather than rewritten.
   * The release date is the statutory date of record on a row the database will
   * not let anyone delete, so overwriting it would lose the recorded date with
   * nothing left saying what it had been. For the same reason the date is
   * refused when it has not arrived yet or falls before the note it releases.
   */
  async releaseLien(input: {
    actorPersonId: string;
    lienId: string;
    releasedOn: string;
    now?: Date;
  }): Promise<ApartmentRegisterLien> {
    const existing = await this.prisma.lienNote.findUnique({
      where: { id: input.lienId },
      select: { id: true, apartmentId: true, notedOn: true, releasedOn: true },
    });
    if (existing === null) {
      throw new ApartmentRegisterError("No such lien note.", "lien-not-found");
    }
    if (existing.releasedOn !== null) {
      throw new ApartmentRegisterError(
        "That lien note was already released.",
        "lien-already-released",
      );
    }

    const releasedOn = statutoryDateColumn(
      input.releasedOn,
      input.now ?? new Date(),
    );
    // Both are date columns, midnight UTC, so comparing the instants compares
    // the days.
    if (releasedOn.getTime() < existing.notedOn.getTime()) {
      throw new ApartmentRegisterError(
        "A lien note cannot be released before the day it was noted.",
        "lien-released-before-noted",
      );
    }

    return this.prisma.$transaction(async (tx) => {
      // Conditional on the note still being unreleased, so two releases
      // arriving together cannot both write: the loser sees no row and is
      // answered with the same refusal as a sequential second attempt.
      const claimed = await tx.lienNote.updateMany({
        where: { id: input.lienId, releasedOn: null },
        data: { releasedOn },
      });
      if (claimed.count === 0) {
        throw new ApartmentRegisterError(
          "That lien note was already released.",
          "lien-already-released",
        );
      }

      const lien = await tx.lienNote.findUniqueOrThrow({
        where: { id: input.lienId },
      });

      await this.audit.record(
        {
          action: "APARTMENT_REGISTER_LIEN_RELEASED",
          channel: "WEB",
          actorPersonId: input.actorPersonId,
          targetKind: "lienNote",
          targetId: lien.id,
          context: {
            apartmentId: existing.apartmentId,
            releasedOn: formatDateColumn(lien.releasedOn),
          },
        },
        tx,
      );

      return toLien(lien);
    });
  }

  /**
   * The board records that a tenant-ownership has ceased (upphorande).
   *
   * The event Lag (2026:484) 3 kap. 4 § makes the association report to the
   * cooperative housing register within two weeks of the day it ceased, and
   * 3 kap. 10 § lets Lantmateriet order a late report in under penalty of a
   * fine. The report itself is a later train; the deadline is not, and it is
   * entered in the obligation ledger by this same transaction.
   *
   * The window runs from `tookEffectOn` and never from the day the board typed
   * it in. 3 kap. 4 § says "inom tva veckor fran det att bostadsratten
   * upphorde", and nothing in that section defers the count to the day the
   * association noticed: a termination recorded a month after the general
   * meeting resolved it arrives with its window already closed, which is the
   * true state and the one 3 kap. 10 § attaches a fine to. `createdAt` says
   * when the row was written and is not a statutory date.
   *
   * The row, its obligation and its audit entries share a transaction, as every
   * write to this register does. Nothing here checks the conditions the ground
   * carries - BRL
   * 6 kap. 11 § permits the general meeting's decision on a pledged
   * tenant-ownership only with the lienholder's consent - because those are
   * conditions on the decision the association took, not on recording that it
   * took it, and a register that refused to record a decision already made
   * would leave the association unable to report it.
   */
  async recordTermination(input: {
    actorPersonId: string;
    apartmentId: string;
    kind: TerminationKind;
    tookEffectOn: string;
    reference: string;
    now?: Date;
  }): Promise<ApartmentRegisterTermination> {
    const apartment = await this.prisma.apartment.findUnique({
      where: { id: input.apartmentId },
      select: { id: true },
    });
    if (apartment === null) {
      throw new ApartmentRegisterError(
        "No such apartment.",
        "apartment-not-found",
      );
    }

    const tookEffectOn = statutoryDateColumn(
      input.tookEffectOn,
      input.now ?? new Date(),
    );

    const recorded = await this.prisma.$transaction(async (tx) => {
      const termination = await tx.termination.create({
        data: {
          apartmentId: input.apartmentId,
          kind: input.kind,
          tookEffectOn,
          reference: input.reference.trim(),
        },
      });

      await this.audit.record(
        {
          action: "APARTMENT_REGISTER_TERMINATION_RECORDED",
          channel: "WEB",
          actorPersonId: input.actorPersonId,
          targetKind: "termination",
          targetId: termination.id,
          context: {
            apartmentId: input.apartmentId,
            kind: termination.kind,
            tookEffectOn: formatDateColumn(termination.tookEffectOn),
          },
        },
        tx,
      );

      const obligation = await this.enterObligation(tx, {
        actorPersonId: input.actorPersonId,
        kind: "TERMINATION",
        apartmentId: input.apartmentId,
        terminationId: termination.id,
        triggeredOn: termination.tookEffectOn,
      });

      return { view: toTermination(termination), obligation };
    });

    await this.enqueueBoardNotice(recorded.obligation.id);
    return recorded.view;
  }

  /**
   * The board states which case of Lag (2026:484) 3 kap. 3 § an overgang is,
   * and with it the day its reporting window opens or that there is no window.
   *
   * ## One act and not five
   *
   * The section has four rules and they differ in the two things a duty is made
   * of - the day and the anmalare - so what a board is doing here is choosing
   * between them. Choosing is one statement:
   *
   *   MEMBERSHIP_DECISION carries the day the association decided on membership,
   *   and the two weeks run from it (andra stycket, first sentence).
   *
   *   ALREADY_MEMBER and OUTSIDE_MEMBERSHIP_REQUIREMENT carry no date. There is
   *   no decision to take, and the two weeks run "fran overgangen" instead
   *   (andra stycket, second sentence) - which the register already holds as
   *   `transferredOn`.
   *
   *   TO_THE_ASSOCIATION likewise, on fjarde stycket.
   *
   *   LIENHOLDING_JURIDICAL_PERSON opens no window at all and enters nothing in
   *   the ledger. Forsta stycket assigns that anmalan to the juridical person
   *   that acquired the bostadsratt, so the association owes no report, and a
   *   row in the ledger would be a deadline it does not have on a table nothing
   *   can correct.
   *
   * Recording the date on its own is what this used to be, and the two are one
   * act now because they were never separable in fact: the date is only
   * meaningful in the first case, and until the board said which case applied,
   * an absent date meant either "not minuted yet" or "there is nothing to
   * minute". The register could not tell those apart, and that is precisely why
   * three of the four rules raised no duty at all.
   *
   * ## Refused rather than rewritten once stated
   *
   * Transfer keeps UPDATE, so the database would take a second value, and both
   * columns start a statutory window: overwriting either would move a deadline
   * with nothing left saying where it had been. Claimed conditionally, so two
   * boards recording at once cannot both write and the loser is answered as a
   * sequential second attempt would be. The database says the same - the
   * `transfer_states_what_it_is` trigger refuses a basis that changes.
   *
   * A row whose decision date was recorded before this act existed is refused
   * too. Its duty is already in the ledger, on the right paragraph and the right
   * day, and stating the basis afterwards would add nothing the ledger could
   * act on.
   */
  async recordReportBasis(input: {
    actorPersonId: string;
    transferId: string;
    basis: TransferReportBasis;
    /** Required by MEMBERSHIP_DECISION and refused by every other case. */
    membershipDecidedOn?: string | null;
    now?: Date;
  }): Promise<ApartmentRegisterTransfer> {
    const existing = await this.prisma.transfer.findUnique({
      where: { id: input.transferId },
      select: {
        id: true,
        apartmentId: true,
        kind: true,
        reportBasis: true,
        transferredOn: true,
        membershipDecidedOn: true,
      },
    });
    if (existing === null) {
      throw new ApartmentRegisterError(
        "No such transfer.",
        "transfer-not-found",
      );
    }
    /*
     * An upplatelse is reported on its own day (Lag (2026:484) 3 kap. 2 §), and
     * its duty was entered when it was recorded. 3 kap. 3 § does not reach it at
     * all, so neither a case under that section nor a membership decision date
     * belongs on one - and the ledger and the CHECK would both refuse what this
     * produced, after the transaction had already written into the register.
     * Refused here instead, where the board can read why.
     */
    if (existing.kind === "GRANT") {
      throw new ApartmentRegisterError(
        "An upplatelse is reported from the day of the grant.",
        input.basis === "MEMBERSHIP_DECISION"
          ? "membership-decision-on-a-grant"
          : "report-basis-on-a-grant",
      );
    }
    if (existing.reportBasis !== null) {
      throw new ApartmentRegisterError(
        "That transfer already states which case of 3 kap. 3 § it falls in.",
        "report-basis-already-recorded",
      );
    }
    if (existing.membershipDecidedOn !== null) {
      throw new ApartmentRegisterError(
        "That transfer already carries a membership decision date.",
        "membership-decision-already-recorded",
      );
    }

    const stated = (input.membershipDecidedOn ?? "").trim();
    if (input.basis === "MEMBERSHIP_DECISION") {
      if (stated === "") {
        throw new ApartmentRegisterError(
          "This case runs from the day the association decided on membership, so that day is needed.",
          "membership-decision-required",
        );
      }
    } else if (stated !== "") {
      /*
       * Refused rather than ignored. The date would be dropped silently on its
       * way to a column a CHECK forbids it in, and the board would have typed a
       * statutory date into a register that did not keep it.
       */
      throw new ApartmentRegisterError(
        "This case has no membership decision: its two weeks run from the overgang itself.",
        "membership-decision-not-in-this-case",
      );
    }

    const decidedOn =
      input.basis === "MEMBERSHIP_DECISION"
        ? statutoryDateColumn(stated, input.now ?? new Date())
        : null;

    /*
     * Which day the window opens on, or null where no window opens at all.
     *
     * The ordinary case runs from the membership decision; the three that have
     * no decision run "fran overgangen", which is the transfer's own date; and
     * the juridical person's case opens nothing, because forsta stycket makes
     * the anmalan theirs. Chosen here and stated by the database as well: the
     * trigger on the ledger reads the transfer's own basis back, refuses a row
     * dated from the other column, and refuses a row for that last case
     * outright. The two cannot drift.
     */
    const triggeredOn = reportWindowOpensOn(
      input.basis,
      decidedOn,
      existing.transferredOn,
    );

    const recorded = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.transfer.updateMany({
        where: {
          id: input.transferId,
          reportBasis: null,
          membershipDecidedOn: null,
        },
        data: { reportBasis: input.basis, membershipDecidedOn: decidedOn },
      });
      if (claimed.count === 0) {
        throw new ApartmentRegisterError(
          "That transfer already states which case of 3 kap. 3 § it falls in.",
          "report-basis-already-recorded",
        );
      }

      const transfer = await tx.transfer.findUniqueOrThrow({
        where: { id: input.transferId },
        select: TRANSFER_VIEW_SELECT,
      });

      await this.audit.record(
        {
          action: "APARTMENT_REGISTER_TRANSFER_REPORT_BASIS_RECORDED",
          channel: "WEB",
          actorPersonId: input.actorPersonId,
          targetKind: "transfer",
          targetId: transfer.id,
          context: {
            apartmentId: existing.apartmentId,
            basis: input.basis,
            membershipDecidedOn: formatDateColumn(transfer.membershipDecidedOn),
            transferredOn: formatDateColumn(transfer.transferredOn),
          },
        },
        tx,
      );

      /*
       * The decision date keeps its own entry as well, and it is not a duplicate
       * of the one above. "The board decided on membership on this day" is a
       * fact about a person, and the log has recorded it under that action since
       * the column existed; a data protection officer reading for decisions
       * taken about somebody should not have to know that the action was renamed
       * when a fourth case was added beside it.
       */
      if (decidedOn !== null) {
        await this.audit.record(
          {
            action: "APARTMENT_REGISTER_MEMBERSHIP_DECISION_RECORDED",
            channel: "WEB",
            actorPersonId: input.actorPersonId,
            targetKind: "transfer",
            targetId: transfer.id,
            context: {
              apartmentId: existing.apartmentId,
              membershipDecidedOn: formatDateColumn(
                transfer.membershipDecidedOn,
              ),
              transferredOn: formatDateColumn(transfer.transferredOn),
            },
          },
          tx,
        );
      }

      if (triggeredOn === null) {
        // LIENHOLDING_JURIDICAL_PERSON. The statement is recorded and no duty
        // is: see the doc comment, and the trigger that refuses one.
        return { view: toTransfer(transfer), obligation: null };
      }

      const obligation = await this.enterObligation(tx, {
        actorPersonId: input.actorPersonId,
        kind: "TRANSFER",
        apartmentId: existing.apartmentId,
        transferId: transfer.id,
        triggeredOn,
      });

      return { view: toTransfer(transfer), obligation };
    });

    if (recorded.obligation !== null) {
      await this.enqueueBoardNotice(recorded.obligation.id);
    }
    return recorded.view;
  }

  /**
   * The board records that a registered overlatelse has been havd or has gone
   * back to the seller.
   *
   * Lag (2026:484) 3 kap. 3 § tredje stycket: "Bostadsrattsforeningen ska anmala
   * om en overlatelse som har registrerats har havts eller atergatt till
   * saljaren utan att talan vackts i domstol." A second anmalan about an
   * overgang the association has already reported, and its own event: the row is
   * written to a statutory-tier table beside the transfer rather than onto it,
   * because both are true and the register has to be able to state both.
   *
   * Three conditions in that sentence are the board's to establish and nothing
   * here checks them - that the overlatelse was registered, that the overgang
   * was an overlatelse rather than an inheritance or a bodelning, and that no
   * proceedings were brought. None is answerable from this database, and
   * refusing to record an event that has happened would leave the association
   * unable to report it. That is the reading {@link recordTermination} takes of
   * BRL 6 kap. 11 §'s own conditions.
   *
   * The duty it opens carries no deadline. Every other reporting sentence in
   * 3 kap. says "inom tva veckor"; this one says "ska anmala" and stops. So the
   * ledger row has a null `dueOn` and the queue states the duty without a day,
   * rather than the platform reading fourteen days into a sentence that does not
   * contain them.
   *
   * The row, its obligation and its audit entries share a transaction, as every
   * write to this register does.
   */
  async recordTransferReversal(input: {
    actorPersonId: string;
    transferId: string;
    kind: TransferReversalKind;
    reversedOn: string;
    reference: string;
    now?: Date;
  }): Promise<ApartmentRegisterTransferReversal> {
    const transfer = await this.prisma.transfer.findUnique({
      where: { id: input.transferId },
      select: {
        id: true,
        apartmentId: true,
        kind: true,
        reversal: { select: { id: true } },
      },
    });
    if (transfer === null) {
      throw new ApartmentRegisterError(
        "No such transfer.",
        "transfer-not-found",
      );
    }
    if (transfer.kind === "GRANT") {
      throw new ApartmentRegisterError(
        "An upplatelse has no earlier holder for the bostadsratt to go back to.",
        "transfer-reversal-on-a-grant",
      );
    }
    if (transfer.reversal !== null) {
      throw new ApartmentRegisterError(
        "That transfer is already recorded as reversed.",
        "transfer-reversal-already-recorded",
      );
    }

    const reversedOn = statutoryDateColumn(
      input.reversedOn,
      input.now ?? new Date(),
    );

    const recorded = await this.prisma.$transaction(async (tx) => {
      /*
       * The unique index on transferId is what actually stops a second row -
       * the read above is a refusal the board can act on, and two requests
       * arriving together both pass it. A statutory row nothing can delete is
       * not one to leave to a check-then-write.
       */
      const reversal = await tx.transferReversal.create({
        data: {
          transferId: transfer.id,
          apartmentId: transfer.apartmentId,
          kind: input.kind,
          reversedOn,
          reference: input.reference.trim(),
        },
      });

      await this.audit.record(
        {
          action: "APARTMENT_REGISTER_TRANSFER_REVERSAL_RECORDED",
          channel: "WEB",
          actorPersonId: input.actorPersonId,
          targetKind: "transferReversal",
          targetId: reversal.id,
          context: {
            apartmentId: transfer.apartmentId,
            transferId: transfer.id,
            kind: reversal.kind,
            reversedOn: formatDateColumn(reversal.reversedOn),
          },
        },
        tx,
      );

      const obligation = await this.enterObligation(tx, {
        actorPersonId: input.actorPersonId,
        kind: "TRANSFER_REVERSAL",
        apartmentId: transfer.apartmentId,
        reversalId: reversal.id,
        triggeredOn: reversal.reversedOn,
      });

      return { view: toTransferReversal(reversal), obligation };
    });

    await this.enqueueBoardNotice(recorded.obligation.id);
    return recorded.view;
  }

  /**
   * Puts the board's notice on the queue, after the commit and best effort.
   *
   * After, because by now the register event and its deadline have both been
   * written and neither can be taken back: the obligation ledger refuses UPDATE
   * and DELETE, a termination is as strictly append-only, and a transfer that
   * carries a membership decision date refuses a second one. Letting a queue
   * outage reject the request would report a written register as a failure and
   * invite a retry that writes a second statutory row, since a termination
   * carries no uniqueness constraint - and the deadline would still be running,
   * now with nobody told and the board believing nothing was recorded.
   *
   * Best effort for the same reason it is after: the part that cannot be
   * reconstructed is the deadline, and that is written by the same transaction
   * as the event it is computed from. A notice that never went out is
   * recoverable from the queue screen, which lists every duty whether or not
   * anybody was written to. So this is the one half worth losing, and the
   * move-out reminder's opposite ordering - enqueued by the transaction itself -
   * is right there for the opposite reason.
   *
   * A queue and not a send, because a board has as many seats as it has and
   * every one of them is a separate SMTP conversation. The reasoning is in
   * `register-report-mailer.service.ts`, which is where the sending lives.
   *
   * The failure is named by the obligation and by the class of what went wrong,
   * never by its payload.
   */
  private async enqueueBoardNotice(obligationId: string): Promise<void> {
    try {
      await this.notices.enqueueNotice(obligationId);
    } catch (error) {
      this.logger.error(
        `Reporting obligation notice could not be queued for obligation ${obligationId}: ` +
          failureName(error),
      );
    }
  }

  /**
   * Enters the duty an upplatelse opens, inside the caller's transaction.
   *
   * Lag (2026:484) 3 kap. 2 § makes the association report a grant within two
   * weeks of the grant itself. Unlike an overgang, there is no second date to
   * wait for: the window opens on the day the bostadsratt was granted, which is
   * the transfer row's own `transferredOn`. So the duty is entered by the
   * transaction that records the grant, and there is no later act that could
   * enter it instead.
   *
   * That transaction belongs to the move flow, which is where an upplatelse is
   * recorded - the first holder moving in. Public for that one caller, and it
   * takes the transaction client rather than opening one, so the duty commits
   * with the register event or neither does. The reasoning is the ledger's own,
   * in {@link enterObligation}.
   *
   * The board is told by {@link notifyBoardOfObligation}, after the caller's
   * transaction has committed, which is the same ordering every other duty in
   * this ledger uses and for the same reason.
   */
  async enterGrantObligation(
    tx: Prisma.TransactionClient,
    input: {
      actorPersonId: string;
      apartmentId: string;
      transferId: string;
      /** The day of the upplatelse, as the transfer row records it. */
      grantedOn: Date;
    },
  ): Promise<{ id: string }> {
    return this.enterObligation(tx, {
      actorPersonId: input.actorPersonId,
      kind: "GRANT",
      apartmentId: input.apartmentId,
      transferId: input.transferId,
      triggeredOn: input.grantedOn,
    });
  }

  /**
   * Tells the board that a reporting window has opened, after the transaction
   * that opened it has committed.
   *
   * Public for the move flow, which enters a grant's duty itself. Everything
   * else in this service reaches the same notice through
   * {@link enqueueBoardNotice}, which this is.
   */
  async notifyBoardOfObligation(obligationId: string): Promise<void> {
    await this.enqueueBoardNotice(obligationId);
  }

  /**
   * Enters one duty in the obligation ledger, inside the caller's transaction.
   *
   * Private and takes the transaction client rather than the service's own, so
   * there is no way to reach it that is not already writing the register event
   * the deadline is computed from. That coupling is the guarantee the ledger
   * rests on: an obligation cannot be lost to a crash between the two writes,
   * and a scan that built the ledger afterwards could be missing a deadline
   * nobody would notice was absent.
   *
   * The deadline itself comes from `report-deadline.ts`, and the database states
   * the same rule as a CHECK, so a wrong window is refused rather than recorded.
   *
   * The kind and the event it names travel together as one argument rather than
   * as a kind beside two optional identifiers, so naming a termination on a
   * transfer's clock is a compile error. The database refuses that combination
   * too (`register_report_obligation_event_matches_kind`), and this is the half
   * that says so before anything runs.
   */
  private async enterObligation(
    tx: Prisma.TransactionClient,
    input: {
      actorPersonId: string;
      apartmentId: string;
      /** The day the statutory window opened, as a date column value. */
      triggeredOn: Date;
    } & (
      | { kind: "GRANT"; transferId: string }
      | { kind: "TRANSFER"; transferId: string }
      | { kind: "TERMINATION"; terminationId: string }
      | { kind: "TRANSFER_REVERSAL"; reversalId: string }
    ),
  ): Promise<{
    id: string;
    kind: RegisterReportKind;
    triggeredOn: Date;
    dueOn: Date | null;
  }> {
    const obligation = await tx.registerReportObligation.create({
      data: {
        kind: input.kind,
        apartmentId: input.apartmentId,
        transferId:
          input.kind === "GRANT" || input.kind === "TRANSFER"
            ? input.transferId
            : null,
        terminationId:
          input.kind === "TERMINATION" ? input.terminationId : null,
        reversalId:
          input.kind === "TRANSFER_REVERSAL" ? input.reversalId : null,
        triggeredOn: input.triggeredOn,
        /*
         * No deadline for a reversal, because 3 kap. 3 § tredje stycket sets
         * none. The CHECK on the table states the same rule from the other side
         * - null for this kind and fourteen days for every other - so neither
         * half can drift into inventing a window.
         */
        dueOn:
          input.kind === "TRANSFER_REVERSAL"
            ? null
            : reportDueOn(input.triggeredOn),
      },
    });

    await this.audit.record(
      {
        action: "REGISTER_REPORT_OBLIGATION_RECORDED",
        channel: "WEB",
        actorPersonId: input.actorPersonId,
        targetKind: "registerReportObligation",
        targetId: obligation.id,
        context: {
          kind: obligation.kind,
          apartmentId: obligation.apartmentId,
          transferId: obligation.transferId,
          terminationId: obligation.terminationId,
          reversalId: obligation.reversalId,
          triggeredOn: formatDateColumn(obligation.triggeredOn),
          dueOn: formatDateColumn(obligation.dueOn),
        },
      },
      tx,
    );

    // The row as written, for the notice the caller sends once this transaction
    // has committed. Returned rather than recomposed out there: the dates the
    // message states are the ones the database accepted, and the CHECK on the
    // table is what makes that a meaningful difference.
    return {
      id: obligation.id,
      kind: input.kind,
      triggeredOn: obligation.triggeredOn,
      dueOn: obligation.dueOn,
    };
  }

  /**
   * Records the apartments' participation shares and initial share capitals.
   *
   * Several at once, because a board types eighty of them in one sitting or
   * none: the figures come off a stadgar annex or a spreadsheet the economic
   * manager sent, and a screen that took them one at a time would be eighty
   * round trips and eighty chances to stop halfway.
   *
   * Register content and gated on the register's own capability, like the
   * property designation below rather than like a setting. Both columns are on
   * `Apartment` and both are what the apartment register exists to hold: the
   * insats is statutory tier and confidential to that register, and the
   * andelstal is the figure the association's own stadgar apportion by.
   *
   * ## Recorded and never applied
   *
   * Nothing in this platform derives a fee from the participation share. The
   * word andelstal occurs nowhere in bostadsrattslagen: BRL 9 kap. 5 § forsta
   * stycket 5 makes the basis for calculating the arsavgift a matter for the
   * stadgar, and 9 kap. 13 § makes fixing the avgifter the board's own task. An
   * association may apportion by area, or by a fixed table, and a platform that
   * computed a fee from this column would be enforcing one bylaws construct as
   * if it were statute. The fee screen offers the share as an aid the board
   * accepts or overwrites, and what is stored there is the amount the board
   * stated.
   *
   * ## Corrected in place
   *
   * Not append-only, on the property designation's reading: a share is the
   * apartment's current figure rather than a dated event, and a stadgar change
   * or a correction to a mistyped figure replaces it. The audit entry names
   * which fields moved and never the figures - the insats is confidential to
   * this register and the log is exempt from every purge, so a figure copied in
   * here would outlive both the row and any correction to it.
   *
   * One entry per apartment whose figures actually moved. An entry for an
   * apartment resubmitted unchanged would say an act happened that did not, and
   * a board saving a form of eighty rows to fix one of them would write
   * seventy-nine false records.
   *
   * ## Refused when the apartment changed under the form
   *
   * Every row carries the two figures as the form read them when it opened,
   * and a row whose apartment no longer reads them is refused, the whole save
   * with it. A row states both figures, so without this a board member saving
   * a form opened before a colleague's correction would put the old figure
   * back - the colleague's insats, say, undone by a save that only meant to
   * correct the andelstal - and the log would record it as an ordinary
   * correction. The apartment's row is locked first, so a save that passes the
   * check cannot be overtaken by another before it writes.
   *
   * A row that already reads what it submits is skipped before the check, as
   * {@link recordApartmentParticulars} skips one: two board members typing the
   * same figure, or a save sent twice, is not a conflict.
   */
  async recordApartmentShares(input: {
    actorPersonId: string;
    apartments: readonly (ApartmentShares & {
      apartmentId: string;
      expected: ApartmentShares;
    })[];
  }): Promise<{ recorded: number }> {
    /*
     * Refused before anything is read or written. Two rows naming one apartment
     * have no single answer to what its figures now are: the loop would apply
     * both, the later would silently win, and the log would carry two entries for
     * one change to a confidential statutory register. A form built from the
     * register never sends that, so a request that does is refused whole rather
     * than resolved by a rule nobody chose.
     */
    const seen = new Set<string>();
    for (const apartment of input.apartments) {
      if (seen.has(apartment.apartmentId)) {
        throw new ApartmentRegisterError(
          "The same apartment is listed twice.",
          "apartment-listed-twice",
        );
      }
      seen.add(apartment.apartmentId);
    }

    const written = sortedByApartment(input.apartments).map((apartment) => ({
      apartmentId: apartment.apartmentId,
      submitted: readShares(apartment),
      expected: readShares(apartment.expected),
    }));

    return this.prisma.$transaction(async (tx) => {
      let recorded = 0;

      for (const apartment of written) {
        // Locked before it is read, for the reason the particulars give.
        const locked = await tx.$queryRaw<
          unknown[]
        >`SELECT 1 FROM apartment WHERE id = ${apartment.apartmentId} FOR NO KEY UPDATE`;
        const before =
          locked.length === 0
            ? null
            : await tx.apartment.findUnique({
                where: { id: apartment.apartmentId },
                select: { participationShare: true, initialShareCapital: true },
              });
        if (before === null) {
          throw new ApartmentRegisterError(
            "No such apartment.",
            "apartment-not-found",
          );
        }

        const stored: ApartmentShares = {
          // toFixed() and not toString(): a Decimal writes 0.00000001 as "1e-8",
          // which neither the parser nor the comparison reads.
          participationShare: before.participationShare?.toFixed() ?? null,
          initialShareCapital: before.initialShareCapital?.toFixed(2) ?? null,
        };

        const fields = movedShares(stored, apartment.submitted);
        if (fields.length === 0) {
          continue;
        }

        // Per the method comment. Thrown inside the transaction, so a row
        // written before this one is rolled back with it.
        if (movedShares(stored, apartment.expected).length > 0) {
          throw new ApartmentRegisterError(
            "The apartment's figures changed after the form was opened.",
            "apartment-shares-changed",
          );
        }

        await tx.apartment.update({
          where: { id: apartment.apartmentId },
          data: {
            participationShare: apartment.submitted.participationShare,
            initialShareCapital: apartment.submitted.initialShareCapital,
          },
        });

        await this.audit.record(
          {
            action: "APARTMENT_SHARES_RECORDED",
            channel: "WEB",
            actorPersonId: input.actorPersonId,
            // No subject: which of the apartment's residents that would be is a
            // question the log must not answer by guessing.
            targetPersonId: null,
            targetKind: "apartment",
            targetId: apartment.apartmentId,
            // Which fields moved, never the figures, per the method comment.
            context: { fields },
          },
          tx,
        );

        recorded += 1;
      }

      return { recorded };
    });
  }

  /**
   * Records the apartments' particulars: room count, other spaces, living area
   * and the day Bolagsverket registered the economic plan each was granted
   * under.
   *
   * BRL 9 kap. 10 § forsta stycket 1 and 2 make the register state the rooms,
   * the other spaces and the plan's registration date for every apartment, and
   * 11 § puts them on the holder's extract. The living area is not in that
   * list; it is here because Fastighetsmaklarlagen (2021:516) 3 kap. 15 § 3 has
   * a broker describe the apartment's size, and the board is who knows it.
   *
   * Several at once and gated as the shares are, for the reasons
   * {@link recordApartmentShares} gives: a board copies these off the economic
   * plan for every apartment in one sitting, and they are content of this
   * confidential register.
   *
   * ## A separate act from the shares
   *
   * The two forms are typed from different documents - the shares off a stadgar
   * annex, these off the economic plan and the upplatelseavtal - and a row
   * states every figure in its act, so folding these into the shares would
   * make a board correcting one andelstal restate a description it never
   * looked at.
   *
   * ## Corrected in place, audited by field
   *
   * Each describes the apartment as it is, and a renovation the board permits
   * changes the first three. The audit entry names which fields moved and not
   * what they moved to, as the shares' entry does: the register is confidential,
   * the description of the spaces is free text a board types, and the log is
   * exempt from every purge. One entry per apartment whose particulars moved,
   * and none for one resubmitted unchanged.
   *
   * ## Refused when the apartment changed under the form
   *
   * Every row carries what the form read when it opened, and a row whose
   * apartment no longer reads that is refused, the whole save with it. The form
   * sends all four fields of a row, so without this a board member saving a
   * form opened before a colleague's correction would put the old value back -
   * the colleague's room count, say, undone by a save that only meant to add a
   * living area - and the log would record it as an ordinary correction. The
   * apartment's row is locked first, so a save that passes the check cannot be
   * overtaken by another before it writes.
   *
   * A row that already reads what it submits is skipped before the check: two
   * board members typing the same correction, or a save sent twice, is not a
   * conflict.
   */
  async recordApartmentParticulars(input: {
    actorPersonId: string;
    apartments: readonly (ApartmentParticulars & {
      apartmentId: string;
      expected: ApartmentParticulars;
    })[];
    now?: Date;
  }): Promise<{ recorded: number }> {
    // Refused whole, before anything is read, for the reason the shares give.
    const seen = new Set<string>();
    for (const apartment of input.apartments) {
      if (seen.has(apartment.apartmentId)) {
        throw new ApartmentRegisterError(
          "The same apartment is listed twice.",
          "apartment-listed-twice",
        );
      }
      seen.add(apartment.apartmentId);
    }

    const now = input.now ?? new Date();
    const written = sortedByApartment(input.apartments).map((apartment) => {
      const submitted = readParticulars(apartment);
      return {
        apartmentId: apartment.apartmentId,
        submitted,
        expected: readParticulars(apartment.expected),
        // A plan Bolagsverket has not registered yet has no registration date,
        // so a day that has not arrived is refused as every other statutory
        // date on this register is. The expected date is only compared, never
        // written, so it is not asked.
        economicPlanRegisteredOn:
          submitted.economicPlanRegisteredOn === null
            ? null
            : statutoryDateColumn(submitted.economicPlanRegisteredOn, now),
      };
    });

    return this.prisma.$transaction(async (tx) => {
      let recorded = 0;

      for (const apartment of written) {
        // FOR NO KEY UPDATE, for the reason lockPlugin gives: two saves of one
        // apartment wait for each other, and nothing referencing it is blocked.
        const locked = await tx.$queryRaw<
          unknown[]
        >`SELECT 1 FROM apartment WHERE id = ${apartment.apartmentId} FOR NO KEY UPDATE`;
        const before =
          locked.length === 0
            ? null
            : await tx.apartment.findUnique({
                where: { id: apartment.apartmentId },
                select: {
                  roomCount: true,
                  otherSpaces: true,
                  livingArea: true,
                  economicPlanRegisteredOn: true,
                },
              });
        if (before === null) {
          throw new ApartmentRegisterError(
            "No such apartment.",
            "apartment-not-found",
          );
        }

        const stored: ApartmentParticulars = {
          roomCount: before.roomCount,
          otherSpaces: before.otherSpaces,
          livingArea: before.livingArea?.toFixed(1) ?? null,
          economicPlanRegisteredOn: formatDateColumn(
            before.economicPlanRegisteredOn,
          ),
        };

        const fields = movedParticulars(stored, apartment.submitted);
        if (fields.length === 0) {
          continue;
        }

        // Per the method comment. Thrown inside the transaction, so a row
        // written before this one is rolled back with it.
        if (movedParticulars(stored, apartment.expected).length > 0) {
          throw new ApartmentRegisterError(
            "The apartment's particulars changed after the form was opened.",
            "apartment-particulars-changed",
          );
        }

        await tx.apartment.update({
          where: { id: apartment.apartmentId },
          data: {
            roomCount: apartment.submitted.roomCount,
            otherSpaces: apartment.submitted.otherSpaces,
            livingArea: apartment.submitted.livingArea,
            economicPlanRegisteredOn: apartment.economicPlanRegisteredOn,
          },
        });

        await this.audit.record(
          {
            action: "APARTMENT_PARTICULARS_RECORDED",
            channel: "WEB",
            actorPersonId: input.actorPersonId,
            // No subject, for the reason the shares' entry gives.
            targetPersonId: null,
            targetKind: "apartment",
            targetId: apartment.apartmentId,
            // Which fields moved, never the values, per the method comment.
            context: { fields },
          },
          tx,
        );

        recorded += 1;
      }

      return { recorded };
    });
  }

  /**
   * Records the association's authoritative property designation.
   *
   * Register content rather than a setting, which is why it is written here and
   * not in the settings module: the designation identifies the property the
   * register's apartments are in, the cooperative housing register holds data
   * about the bostadsrattslagenhet (Lag (2026:484) 2 kap. 1 § forsta stycket 1)
   * which the association has to supply (Lag (2026:485) 3 §), and 6 § of that
   * act drops the duty where the data can instead be taken from
   * fastighetsregistret or lagenhetsregistret - registers keyed on this
   * designation.
   *
   * association_facts carries a designation of its own and keeps it. That one is
   * prose the board publishes to a broker, and that model forbids statutory data
   * being derived from it; this one is the register's. Correctable in place - a
   * fastighetsbildning renames a property - and the audit entry carries what it
   * was changed from as well as to, because "the designation was wrong for a
   * year" is a question the log has to be able to answer.
   */
  async recordPropertyDesignation(input: {
    actorPersonId: string;
    propertyDesignation: string | null;
  }): Promise<{ propertyDesignation: string | null }> {
    const trimmed = input.propertyDesignation?.trim() ?? "";
    const designation = trimmed === "" ? null : trimmed;

    const association = await this.prisma.association.findUnique({
      where: { id: 1 },
      select: { propertyDesignation: true },
    });
    if (association === null) {
      throw new ApartmentRegisterError(
        "The association has not been set up yet.",
        "association-not-set-up",
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.association.update({
        where: { id: 1 },
        data: { propertyDesignation: designation },
        select: { propertyDesignation: true },
      });

      await this.audit.record(
        {
          action: "ASSOCIATION_PROPERTY_DESIGNATION_RECORDED",
          channel: "WEB",
          actorPersonId: input.actorPersonId,
          targetKind: "association",
          targetId: "1",
          context: {
            // The designation names a property and not a person, and the
            // register extract prints it, so both values belong in the entry:
            // what it was and what it became is the whole content of the act.
            from: association.propertyDesignation,
            to: updated.propertyDesignation,
          },
        },
        tx,
      );

      return updated;
    });
  }

  /**
   * Records on what footing the association's buildings stand on their land,
   * and the two fields that answer makes reportable.
   *
   * Forordning (2026:898) 2 kap. 4 § forsta stycket 4 registers the
   * association's lagfarts- och tomtrattsinnehav. Andra stycket replaces it:
   * "Om bostadsrattsforeningens byggnad eller byggnader star pa mark som
   * foreningen varken ager eller innehar med tomtratt, ska uppgift om
   * fastighetsbeteckning, taxeringsenhetsnummer och fastighetstyp redovisas i
   * stallet for uppgift om lagfarts- eller tomtrattsinnehav."
   *
   * Register content and here rather than in the settings module, for the reason
   * {@link recordPropertyDesignation} gives about the designation it decides the
   * reporting of. association_facts holds a `siteLeasehold` boolean the board
   * writes for a broker, and it is not this answer twice over: false there means
   * the association owns the land, so that column has no value at all for
   * buildings standing on land it does neither - the case the paragraph turns
   * on. Deriving a statutory answer from that page is forbidden by its own model
   * besides.
   *
   * The two conditional fields are cleared where the tenure is not OTHER rather
   * than refused, because a board correcting a mistaken tenure would otherwise
   * be stopped by values that only existed on the strength of the mistake. What
   * is refused is stating them alongside a tenure that does not report them: the
   * database says the same with a CHECK, and a value silently dropped is a
   * statutory field the board believes it recorded.
   *
   * A field the request does not mention is left as recorded, which is the same
   * rule read from the other side. Omitted and cleared are two different acts,
   * and only the tenure decides whether the register reports these columns at
   * all: a request restating the tenure as OTHER without repeating them would
   * otherwise drop two fields Forordning (2026:898) 2 kap. 4 § andra stycket
   * requires in that very case, answer 200, and leave the values only in the
   * audit entry. Stating null or an empty string still clears one, since that is
   * a board saying the field has no value rather than saying nothing about it.
   *
   * One act and one audit entry, because the three are decided together: the two
   * fields are only reportable on the strength of the tenure, and an entry per
   * column would leave the log unable to say so.
   */
  async recordLandTenure(input: {
    actorPersonId: string;
    landTenure: LandTenure | null;
    taxAssessmentUnitNumber?: string | null;
    propertyType?: string | null;
  }): Promise<{
    landTenure: LandTenure | null;
    taxAssessmentUnitNumber: string | null;
    propertyType: string | null;
  }> {
    const blank = (value: string | null | undefined): string | null => {
      const trimmed = value?.trim() ?? "";
      return trimmed === "" ? null : trimmed;
    };
    const statedNumber = blank(input.taxAssessmentUnitNumber);
    const statedType = blank(input.propertyType);

    /**
     * What to write for one conditional field.
     *
     * Null wherever the tenure stops reporting it. Otherwise `undefined`, which
     * is Prisma's "no change", for a field the request never mentioned, and the
     * stated value - null included - for one it did.
     */
    const written = (
      field: string | null | undefined,
      stated: string | null,
    ): string | null | undefined => {
      if (input.landTenure !== "OTHER") {
        return null;
      }
      return field === undefined ? undefined : stated;
    };

    if (
      input.landTenure !== "OTHER" &&
      (statedNumber !== null || statedType !== null)
    ) {
      throw new ApartmentRegisterError(
        "Taxeringsenhetsnummer and fastighetstyp are reported only where the buildings stand on land the association neither owns nor holds with tomtratt.",
        "property-fields-need-other-tenure",
      );
    }

    const association = await this.prisma.association.findUnique({
      where: { id: 1 },
      select: {
        landTenure: true,
        taxAssessmentUnitNumber: true,
        propertyType: true,
      },
    });
    if (association === null) {
      throw new ApartmentRegisterError(
        "The association has not been set up yet.",
        "association-not-set-up",
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.association.update({
        where: { id: 1 },
        data: {
          landTenure: input.landTenure,
          taxAssessmentUnitNumber: written(
            input.taxAssessmentUnitNumber,
            statedNumber,
          ),
          propertyType: written(input.propertyType, statedType),
        },
        select: {
          landTenure: true,
          taxAssessmentUnitNumber: true,
          propertyType: true,
        },
      });

      await this.audit.record(
        {
          action: "ASSOCIATION_LAND_TENURE_RECORDED",
          channel: "WEB",
          actorPersonId: input.actorPersonId,
          targetKind: "association",
          targetId: "1",
          context: {
            // What each was and what each became. None of the three names a
            // person, all three are printed on the register extract, and "the
            // tenure was wrong for a year" is a question the log has to answer -
            // which is the reasoning the property designation's entry gives.
            from: association,
            to: updated,
          },
        },
        tx,
      );

      return updated;
    });
  }

  /**
   * Which apartments this request may read.
   *
   * A tenant-owner reads the apartments they currently hold and nothing else,
   * and asking for one they do not hold is answered as if it did not exist
   * rather than as a refusal: a 403 on a specific apartment id would confirm
   * that the apartment exists to someone with no right to know.
   */
  private async scopeFor(query: ApartmentRegisterQuery): Promise<string[]> {
    if (query.audience === "board") {
      if (query.apartmentId === null) {
        const apartments = await this.prisma.apartment.findMany({
          select: { id: true },
        });
        return apartments.map((apartment) => apartment.id);
      }
      const apartment = await this.prisma.apartment.findUnique({
        where: { id: query.apartmentId },
        select: { id: true },
      });
      if (apartment === null) {
        throw new ApartmentRegisterError(
          "No such apartment.",
          "apartment-not-found",
        );
      }
      return [apartment.id];
    }

    const held = await this.prisma.residency.findMany({
      where: {
        personId: query.actorPersonId,
        role: "MEMBER",
        ...residencyHeldOn(localDayOf(new Date())),
        ...(query.apartmentId === null
          ? {}
          : { apartmentId: query.apartmentId }),
      },
      select: { apartmentId: true },
    });

    if (query.apartmentId !== null && held.length === 0) {
      throw new ApartmentRegisterError(
        "No such apartment.",
        "apartment-not-found",
      );
    }
    return [...new Set(held.map((residency) => residency.apartmentId))];
  }

  private async build(
    tx: Prisma.TransactionClient,
    query: ApartmentRegisterQuery,
    apartmentIds: readonly string[],
    now: Date,
  ): Promise<ApartmentRegisterExtract> {
    const association = await tx.association.findUnique({
      where: { id: 1 },
      select: {
        name: true,
        organizationNumber: true,
        propertyDesignation: true,
        landTenure: true,
        taxAssessmentUnitNumber: true,
        propertyType: true,
      },
    });

    const apartments = await tx.apartment.findMany({
      where: { id: { in: [...apartmentIds] } },
      orderBy: [...APARTMENT_REGISTER_ORDER],
      select: {
        id: true,
        number: true,
        roomCount: true,
        otherSpaces: true,
        livingArea: true,
        economicPlanRegisteredOn: true,
        initialShareCapital: true,
        participationShare: true,
        address: { select: { street: true, number: true } },
        // Tenant-ownerships only. A non-member resident is address book
        // content; the apartment register records who holds the apartment.
        residencies: {
          where: { role: "MEMBER" },
          orderBy: [{ movedInOn: "desc" }],
          select: {
            movedInOn: true,
            movedOutOn: true,
            person: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                protectedPersonalData: true,
                personalIdentityNumberCipher: true,
              },
            },
          },
        },
        lienNotes: {
          // The id breaks a tie between two liens noted on the same day, so the
          // screen's "entry n of m" names the same row after every read.
          orderBy: [{ notedOn: "desc" }, { id: "asc" }],
          select: {
            id: true,
            creditor: true,
            notedOn: true,
            releasedOn: true,
            amount: true,
          },
        },
        transfers: {
          orderBy: [{ transferredOn: "desc" }],
          select: TRANSFER_VIEW_SELECT,
        },
        transferReversals: {
          orderBy: [{ reversedOn: "desc" }],
          select: {
            id: true,
            transferId: true,
            kind: true,
            reversedOn: true,
            reference: true,
          },
        },
        terminations: {
          orderBy: [{ tookEffectOn: "desc" }],
          select: {
            id: true,
            kind: true,
            tookEffectOn: true,
            reference: true,
          },
        },
      },
    });

    const rows: ApartmentRegisterRow[] = [];
    for (const apartment of apartments) {
      const holders: ApartmentRegisterHolder[] = [];
      for (const residency of apartment.residencies) {
        // A tenant-owner's own extract discloses their own number and nobody
        // else's. The apartment lists every holder it has ever had, so a
        // co-holder's and a previous holder's numbers are on this row too, and
        // the masking matrix answers "another resident, signed in" with never.
        // The board's full statutory copy, which carries all of them, is a
        // separate request behind protectedData:reveal.
        const mayReadIdentityNumber =
          query.includeIdentityNumbers &&
          (query.audience === "board" ||
            residency.person.id === query.actorPersonId);

        holders.push({
          personId: residency.person.id,
          name: `${residency.person.firstName} ${residency.person.lastName}`.trim(),
          protectedPersonalData: residency.person.protectedPersonalData,
          personalIdentityNumber: await this.identityNumber(
            residency.person.personalIdentityNumberCipher,
            mayReadIdentityNumber,
          ),
          heldFrom: formatDateColumn(residency.movedInOn) ?? "",
          heldUntil: formatDateColumn(residency.movedOutOn),
        });
      }

      rows.push({
        apartmentId: apartment.id,
        designation: `${apartment.address.street} ${apartment.address.number} ${apartment.number}`,
        number: apartment.number,
        addressLabel: `${apartment.address.street} ${apartment.address.number}`,
        roomCount: apartment.roomCount,
        otherSpaces: apartment.otherSpaces,
        livingArea: apartment.livingArea?.toFixed(1) ?? null,
        economicPlanRegisteredOn: formatDateColumn(
          apartment.economicPlanRegisteredOn,
        ),
        initialShareCapital: apartment.initialShareCapital?.toString() ?? null,
        // In normal notation, as the form sends it back in `expected`: see
        // recordApartmentShares.
        participationShare: apartment.participationShare?.toFixed() ?? null,
        holders,
        liens: apartment.lienNotes.map(toLien),
        transfers: apartment.transfers.map(toTransfer),
        transferReversals: apartment.transferReversals.map(toTransferReversal),
        terminations: apartment.terminations.map(toTermination),
      });
    }

    return {
      housingCooperative: {
        name: association?.name ?? "",
        organizationNumber: association?.organizationNumber ?? null,
        propertyDesignation: association?.propertyDesignation ?? null,
        landTenure: association?.landTenure ?? null,
        taxAssessmentUnitNumber: association?.taxAssessmentUnitNumber ?? null,
        propertyType: association?.propertyType ?? null,
      },
      /*
       * The association's own calendar day, not the UTC one. This stamps the
       * statutory extract of the apartment register (BRL 9 kap.), handed to a
       * tenant-owner or an authority, and an extract produced at half past
       * midnight on the 6th of March would otherwise state the 5th.
       */
      generatedOn: formatLocalDay(localDayOf(now)),
      identityNumbersIncluded: query.includeIdentityNumbers,
      audience: query.audience,
      rows,
    };
  }

  /**
   * The holder's personal identity number.
   *
   * Masked unless this copy of the extract is the full statutory document. The
   * ciphertext is not decrypted in the masked case, so the number never exists
   * in the process and cannot reach a log, a trace or a serialiser by mistake.
   */
  private async identityNumber(
    cipher: string | null,
    include: boolean,
  ): Promise<RegisterIdentityNumber> {
    if (!include) {
      return { state: "masked", hasValue: cipher !== null };
    }
    return {
      state: "visible",
      value:
        cipher === null
          ? null
          : await this.encryption.decrypt(
              "person.personalIdentityNumber",
              cipher,
            ),
    };
  }
}

function toLien(lien: {
  id: string;
  creditor: string;
  notedOn: Date;
  releasedOn: Date | null;
  amount: { toString: () => string } | null;
}): ApartmentRegisterLien {
  return {
    id: lien.id,
    creditor: lien.creditor,
    notedOn: formatDateColumn(lien.notedOn) ?? "",
    releasedOn: formatDateColumn(lien.releasedOn),
    amount: lien.amount?.toString() ?? null,
  };
}

/**
 * Which day each case of Lag (2026:484) 3 kap. 3 § opens its window on, and
 * which opens none.
 *
 * A switch over the whole enum rather than a chain of comparisons, so a case
 * added to {@link TransferReportBasis} without a day named here is a compile
 * error: it would reach the default, where the basis must be `never`. A
 * fall-through would silently give a new case the transfer's own date, which is
 * the answer three of the five want and would be wrong for the two that do not -
 * and it would be wrong on a row that opens a statutory deadline in an
 * append-only ledger.
 *
 * A switch rather than a lookup table indexed by the basis: the basis comes from
 * a request, and indexing an object with it would reach `toString` or
 * `constructor` for a value the schema had not refused. A value outside the enum
 * throws here instead.
 *
 * @param basis Which case of 3 kap. 3 § the transfer falls in.
 * @param decidedOn The membership decision date, where the case has one.
 * @param transferredOn The day of the overgang.
 */
function reportWindowOpensOn(
  basis: TransferReportBasis,
  decidedOn: Date | null,
  transferredOn: Date,
): Date | null {
  switch (basis) {
    // Andra stycket, first sentence: "inom tva veckor fran det att
    // bostadsrattsforeningen beslutat om medlemskap i foreningen".
    case "MEMBERSHIP_DECISION":
      return decidedOn;
    // Andra stycket, second sentence: "i stallet ... inom tva veckor fran
    // overgangen".
    case "ALREADY_MEMBER":
    case "OUTSIDE_MEMBERSHIP_REQUIREMENT":
    // Fjarde stycket: "Om en bostadsratt har overgatt till foreningen, ska
    // anmalan goras inom tva veckor fran overgangen."
    case "TO_THE_ASSOCIATION":
      return transferredOn;
    // Forsta stycket, second sentence: the anmalan is the juridical person's,
    // so the association's ledger gets no row and no day.
    case "LIENHOLDING_JURIDICAL_PERSON":
      return null;
    default: {
      const unknown: never = basis;
      throw new Error(`${String(unknown)} is not a case of 3 kap. 3 §.`);
    }
  }
}

/**
 * What a transfer row has to carry to be rendered as one.
 *
 * A shared constant rather than the same object written at each call site: the
 * extract and the two acts that answer with a transfer all build the same view,
 * and a column added to it in one place and not the others is a field that is
 * present on one path and absent on the next.
 */
const TRANSFER_VIEW_SELECT = {
  id: true,
  transferredOn: true,
  kind: true,
  reportBasis: true,
  membershipDecidedOn: true,
  price: true,
  agreementReference: true,
  agreementDocumentPath: true,
  fromPerson: { select: { firstName: true, lastName: true } },
  toPerson: { select: { firstName: true, lastName: true } },
} as const satisfies Prisma.TransferSelect;

/**
 * One transfer as the extract states it.
 *
 * A function rather than an inline map because two callers now build it: the
 * extract, and recording which case of 3 kap. 3 § the overgang is, which answers
 * with the row it changed. Two spellings of one payload is how a field ends up
 * on one path and not the other.
 */
function toTransfer(transfer: {
  id: string;
  kind: TransferKind | null;
  reportBasis: TransferReportBasis | null;
  transferredOn: Date;
  membershipDecidedOn: Date | null;
  price: { toString: () => string } | null;
  agreementReference: string | null;
  agreementDocumentPath: string | null;
  fromPerson: { firstName: string; lastName: string } | null;
  toPerson: { firstName: string; lastName: string };
}): ApartmentRegisterTransfer {
  return {
    id: transfer.id,
    kind: transfer.kind,
    transferredOn: formatDateColumn(transfer.transferredOn) ?? "",
    membershipDecidedOn: formatDateColumn(transfer.membershipDecidedOn),
    reportBasis: transfer.reportBasis,
    fromName:
      transfer.fromPerson === null
        ? null
        : `${transfer.fromPerson.firstName} ${transfer.fromPerson.lastName}`.trim(),
    toName:
      `${transfer.toPerson.firstName} ${transfer.toPerson.lastName}`.trim(),
    price: transfer.price?.toString() ?? null,
    agreementReference:
      transfer.agreementReference ?? transfer.agreementDocumentPath,
  };
}

function toTransferReversal(reversal: {
  id: string;
  transferId: string;
  kind: TransferReversalKind;
  reversedOn: Date;
  reference: string;
}): ApartmentRegisterTransferReversal {
  return {
    id: reversal.id,
    transferId: reversal.transferId,
    kind: reversal.kind,
    reversedOn: formatDateColumn(reversal.reversedOn) ?? "",
    reference: reversal.reference,
  };
}

function toTermination(termination: {
  id: string;
  kind: TerminationKind;
  tookEffectOn: Date;
  reference: string;
}): ApartmentRegisterTermination {
  return {
    id: termination.id,
    kind: termination.kind,
    tookEffectOn: formatDateColumn(termination.tookEffectOn) ?? "",
    reference: termination.reference,
  };
}

/**
 * The value a statutory `@db.Date` column takes, or the refusal.
 *
 * The check and the conversion both live in `statutory-date.ts`, which is pure
 * and where the daylight-saving boundary is tested; this only turns its answer
 * into the refusal a board reads.
 */
function statutoryDateColumn(text: string, now: Date): Date {
  const parsed = statutoryDate(text, now);
  if (parsed.ok) {
    return parsed.column;
  }
  throw new ApartmentRegisterError(
    parsed.problem === "date-not-a-calendar-date"
      ? "That is not a calendar date."
      : "That date has not arrived yet.",
    parsed.problem,
  );
}

/**
 * A participation share as the column holds it, or the refusal.
 *
 * `Decimal(12, 8)` and so its own pattern rather than the kronor-and-ore one
 * every money field in this product uses: an andelstal is a proportion, it is
 * written as a fraction of one or as a percentage depending on the stadgar, and
 * eight decimal places is what the column was given so that a share of an
 * eighty-flat association divides without a remainder the board has to round
 * away.
 *
 * Refused and never rounded, on the rule the amounts follow: a share the board
 * did not state is a share nobody decided on, and the stadgar are where the
 * figure comes from.
 */
function readParticipationShare(value: string | null): string | null {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") {
    // Cleared rather than stored empty: the register states a share or says
    // none is recorded, and an empty string is neither.
    return null;
  }
  if (!/^\d{1,4}(\.\d{1,8})?$/.test(trimmed)) {
    throw new ApartmentRegisterError(
      "That is not a participation share.",
      "participation-share-not-a-number",
    );
  }
  return trimmed;
}

/**
 * An initial share capital as the column holds it, or the refusal.
 *
 * The kronor-and-ore pattern every money field in this product uses, because an
 * insats is a sum of money: `DECIMAL(14, 2)`, at most two decimals, refused
 * rather than rounded.
 */
function readInitialShareCapital(value: string | null): string | null {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") {
    return null;
  }
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(trimmed)) {
    throw new ApartmentRegisterError(
      "That is not a sum of kronor and ore.",
      "initial-share-capital-not-a-sum",
    );
  }
  return trimmed;
}

/**
 * An apartment's two figures as a save states them, and as they are compared:
 * each a decimal string, or null where none is recorded.
 */
interface ApartmentShares {
  participationShare: string | null;
  initialShareCapital: string | null;
}

/**
 * A row's figures read as the columns hold them, or the refusal.
 *
 * Applied to what a row expects as well as to what it submits, so the two are
 * compared with the stored figures on the same terms.
 */
function readShares(values: ApartmentShares): ApartmentShares {
  return {
    participationShare: readParticipationShare(values.participationShare),
    initialShareCapital: readInitialShareCapital(values.initialShareCapital),
  };
}

/**
 * The figures that differ between two readings, in the form's order.
 *
 * By value, so "0.05" and "0.05000000" are the same figure: see
 * {@link sameDecimal}.
 */
function movedShares(
  was: ApartmentShares,
  becomes: ApartmentShares,
): ("participationShare" | "initialShareCapital")[] {
  return (
    [
      [
        "participationShare",
        sameDecimal(was.participationShare, becomes.participationShare),
      ],
      [
        "initialShareCapital",
        sameDecimal(was.initialShareCapital, becomes.initialShareCapital),
      ],
    ] as const
  )
    .filter(([, same]) => !same)
    .map(([field]) => field);
}

/**
 * A room count as the column holds it, or the refusal.
 *
 * A whole number from 0 to 99, the bounds the database states as well. Zero is
 * this application's way of recording a unit with no room in it, a storeroom
 * held as a lokal say, and not a value the statute defines; the upper bound
 * catches a typo rather than describing any apartment.
 */
function readRoomCount(value: number | null): number | null {
  if (value === null) {
    return null;
  }
  if (!Number.isInteger(value) || value < 0 || value > 99) {
    throw new ApartmentRegisterError(
      "That is not a number of rooms.",
      "room-count-not-a-count",
    );
  }
  return value;
}

/**
 * A living area as the column holds it, or the refusal.
 *
 * Square metres with at most one decimal, `DECIMAL(6, 1)`, and more than
 * nothing. Refused rather than rounded, on the rule every figure on this
 * register follows: an area the board did not state is an area nobody
 * measured.
 */
function readLivingArea(value: string | null): string | null {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") {
    return null;
  }
  if (!/^\d{1,5}(\.\d)?$/.test(trimmed) || !/[1-9]/.test(trimmed)) {
    throw new ApartmentRegisterError(
      "That is not an area in square metres.",
      "living-area-not-an-area",
    );
  }
  return trimmed;
}

/**
 * An apartment's particulars as a save states them, and as they are compared:
 * the area as a decimal string, the date as "YYYY-MM-DD".
 */
interface ApartmentParticulars {
  roomCount: number | null;
  otherSpaces: string | null;
  livingArea: string | null;
  economicPlanRegisteredOn: string | null;
}

/**
 * A row's particulars read as the columns hold them, or the refusal.
 *
 * Applied to what a row expects as well as to what it submits, so the two are
 * compared with the stored values on the same terms.
 */
function readParticulars(values: ApartmentParticulars): ApartmentParticulars {
  const spaces = values.otherSpaces?.trim() ?? "";
  const registered = values.economicPlanRegisteredOn?.trim() ?? "";
  return {
    roomCount: readRoomCount(values.roomCount),
    // Cleared rather than stored empty: the register states a description or
    // says none is recorded, and the database refuses a blank one.
    otherSpaces: spaces === "" ? null : spaces,
    livingArea: readLivingArea(values.livingArea),
    economicPlanRegisteredOn: registered === "" ? null : registered,
  };
}

/**
 * The rows of one save in the order of their apartment ids rather than the
 * client's.
 *
 * A save takes its rows' locks one after another inside one transaction, so two
 * saves of overlapping apartments sent in opposite order each hold the row the
 * other waits for, and Postgres ends one of them with a deadlock (40P01) that
 * the caller sees as a 500. Every save taking them in the same order makes the
 * second wait for the first instead. Compared by code unit rather than by
 * locale, because only that every save agrees on matters, not what the order is.
 */
function sortedByApartment<T extends { apartmentId: string }>(
  rows: readonly T[],
): T[] {
  return [...rows].sort((a, b) =>
    a.apartmentId < b.apartmentId ? -1 : a.apartmentId > b.apartmentId ? 1 : 0,
  );
}

/** The particulars that differ between two readings, in the form's order. */
function movedParticulars(
  was: ApartmentParticulars,
  becomes: ApartmentParticulars,
): ("roomCount" | "otherSpaces" | "livingArea" | "economicPlanRegisteredOn")[] {
  return (
    [
      ["roomCount", was.roomCount === becomes.roomCount],
      ["otherSpaces", was.otherSpaces === becomes.otherSpaces],
      ["livingArea", sameDecimal(was.livingArea, becomes.livingArea)],
      [
        "economicPlanRegisteredOn",
        was.economicPlanRegisteredOn === becomes.economicPlanRegisteredOn,
      ],
    ] as const
  )
    .filter(([, same]) => !same)
    .map(([field]) => field);
}

/**
 * Whether two decimal strings state the same figure.
 *
 * Compared by value rather than by text, so "0.05" and "0.05000000" are one
 * figure: the column renders every stored share to its full scale, and a
 * comparison by text would call every resubmitted form a change and write an
 * audit entry for an act that did not happen.
 *
 * By normalising the digits rather than by parsing to a number. A
 * `DECIMAL(14, 2)` runs to fourteen significant digits and a double carries
 * fifteen or sixteen, so the two figures this compares would survive a float
 * today - but the rule this product holds everywhere else is that a stored
 * decimal never travels through binary floating point, and a column widened
 * later would break the comparison silently rather than loudly.
 */
function sameDecimal(was: string | null, becomes: string | null): boolean {
  if (was === null || becomes === null) {
    return was === becomes;
  }
  return normaliseDecimal(was) === normaliseDecimal(becomes);
}

/** A decimal string with no leading or trailing zeros that change nothing. */
function normaliseDecimal(value: string): string {
  const [whole = "", fraction = ""] = value.split(".");
  const digits = whole.replace(/^0+(?=\d)/, "");
  const decimals = fraction.replace(/0+$/, "");
  return decimals === "" ? digits : `${digits}.${decimals}`;
}
