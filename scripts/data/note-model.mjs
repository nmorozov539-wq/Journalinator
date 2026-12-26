import { CARD_SIDES, MAX_THREAD_PIN_COORDINATE, MAX_THREAD_PINS } from "../card-ports.mjs";
import {
  LINK_ENDS, LINK_MATERIALS, LINK_PATTERNS, LINK_SLACK, LINK_THICKNESS, PIN_STYLES
} from "../presentation.mjs";
import { FONTS, PAPERS } from "../skins/registry.mjs";
import { CREATION_TYPE_ID_PATTERN } from "../creation-provenance.mjs";

const fields = foundry.data.fields;

/**
 * schemaVersion 2 note.
 *
 * `body` is the sole content authority. Layout/skin are explicit visual settings;
 * titles, captions and portraits are derived from the body by the document parser
 * and are never persisted here. Thread payloads keep the pre-v2 geometry fields
 * except the former secrecy flags.
 */
const linkPointField = () => new fields.SchemaField({
  x: new fields.NumberField({ required: true, min: 0, max: 1 }),
  y: new fields.NumberField({ required: true, min: 0, max: 1 })
}, { required: false, nullable: true, initial: null });
const pinCoordinate = () => new fields.NumberField({
  required: true, min: -MAX_THREAD_PIN_COORDINATE, max: MAX_THREAD_PIN_COORDINATE
});

export default class NoteModel extends foundry.abstract.TypeDataModel {
  static defineSchema() {
    const linkField = () => new fields.SchemaField({
      id: new fields.StringField({ required: true }),
      targetId: new fields.DocumentIdField(),
      sourceSide: new fields.StringField({ required: false, nullable: true, choices: CARD_SIDES, initial: null }),
      targetSide: new fields.StringField({ required: false, nullable: true, choices: CARD_SIDES, initial: null }),
      sourcePoint: linkPointField(),
      targetPoint: linkPointField(),
      pins: new fields.ArrayField(new fields.SchemaField({ x: pinCoordinate(), y: pinCoordinate() }),
        { required: false, maxLength: MAX_THREAD_PINS, initial: [] }),
      // Stable note-local attachment references. Coordinates live only in the layout card's
      // anchor registry; links store IDs so resizing/rotation cannot drift duplicates.
      sourceAnchorId: new fields.StringField({ required: false, blank: true, initial: "" }),
      targetAnchorId: new fields.StringField({ required: false, blank: true, initial: "" }),
      sourcePinRef: new fields.StringField({ required: false, blank: true, initial: "" }),
      targetPinRef: new fields.StringField({ required: false, blank: true, initial: "" }),
      routeAnchors: new fields.ArrayField(new fields.SchemaField({
        noteId: new fields.DocumentIdField(),
        anchorId: new fields.StringField({ required: true }),
        pinRef: new fields.StringField({ required: false, blank: true, initial: "" })
      }), { required: false, maxLength: 24, initial: [] }),
      material: new fields.StringField({ required: false, choices: LINK_MATERIALS, initial: "linen" }),
      thickness: new fields.NumberField({
        required: true, min: LINK_THICKNESS.min, max: LINK_THICKNESS.max, initial: LINK_THICKNESS.initial
      }),
      slack: new fields.NumberField({
        required: true, min: LINK_SLACK.min, max: LINK_SLACK.max, initial: LINK_SLACK.initial
      }),
      pattern: new fields.StringField({
        required: false, choices: LINK_PATTERNS, initial: "continuous"
      }),
      ends: new fields.StringField({ required: false, choices: LINK_ENDS, initial: "standard" }),
      secondaryColor: new fields.StringField({ required: false, blank: true, initial: "" }),
      label: new fields.StringField({ required: false, blank: true, initial: "" }),
      // Preserved for old logic/history. Never rendered as an arrow or semantic direction.
      direction: new fields.StringField({ required: true, choices: ["none", "one", "two"], initial: "none" }),
      color: new fields.StringField({ required: false, blank: true, initial: "" }),
      lineStyle: new fields.StringField({ required: true, choices: ["solid", "dashed"], initial: "solid" }),
      origin: new fields.StringField({ required: true, choices: ["drawn", "typed"], initial: "drawn" }),
      edited: new fields.BooleanField({ initial: false }),
      createdBy: new fields.StringField({ required: false, blank: true, initial: "" }),
      /** Optional link appearance envelope; absent legacy links stay absent. */
      appearance: new fields.ObjectField({ required: false, nullable: true, initial: null })
    });
    return {
      schemaVersion: new fields.NumberField({ required: true, integer: true, min: 0, initial: 2 }),
      /**
       * Optional appearance envelope (note/stamp). Absent legacy notes stay absent;
       * the Foundry default is null only for newly created documents that omit it.
       * Envelope contents are validated at appearance write boundaries, never by the
       * generic body/layout normalizers.
       */
      appearance: new fields.ObjectField({ required: false, nullable: true, initial: null }),
      // Markdown is exact user text. Foundry StringField trims by default, which would drop
      // leading/trailing whitespace/newlines on every save and desync direct revision checks.
      body: new fields.StringField({ required: true, blank: true, initial: "", trim: false }),
      revision: new fields.NumberField({ required: true, integer: true, min: 0, initial: 0 }),
      layout: new fields.StringField({
        required: true, choices: ["plain", "profile"], initial: "plain"
      }),
      skin: new fields.SchemaField({
        paper: new fields.StringField({
          required: true, choices: Object.keys(PAPERS), initial: "amber"
        }),
        font: new fields.StringField({
          required: true, choices: Object.keys(FONTS), initial: "default"
        }),
        torn: new fields.BooleanField({ initial: false }),
        backgroundImage: new fields.StringField({
          required: false, blank: true, nullable: true, initial: null
        }),
        tiltSeed: new fields.NumberField({ required: true, integer: true, min: 0, initial: 0 })
      }, { required: true, initial: () => ({}) }),
      attachment: new fields.SchemaField({
        mainPinEnabled: new fields.BooleanField({ initial: true }),
        mainSnapRadius: new fields.NumberField({
          required: true, min: 0, max: 64, initial: 24
        }),
        minorSnapRadius: new fields.NumberField({
          required: true, min: 0, max: 32, initial: 6
        }),
        pinStyle: new fields.StringField({ required: false, choices: PIN_STYLES, initial: "default" })
      }, { required: false, initial: () => ({}) }),
      links: new fields.ArrayField(linkField()),
      /**
       * Keyed link storage (additive). Version 0 means the legacy `links` array is authoritative;
       * version 1 means `linkMap` is authoritative. Tombstones prevent a late update/add from
       * resurrecting a deleted link. The migration record keeps deterministic legacy order and is
       * an audit/rollback aid. Readers must use scripts/board/link-store.mjs, never assume the
       * legacy array is current after migration.
       */
      linkStorageVersion: new fields.NumberField({
        required: false, integer: true, min: 0, max: 1, initial: 0
      }),
      linkMap: new fields.TypedObjectField(linkField(), {
        required: false, initial: () => ({})
      }),
      linkTombstones: new fields.TypedObjectField(new fields.SchemaField({
        at: new fields.NumberField({ required: true, min: 0 }),
        by: new fields.StringField({ required: false, blank: true, initial: "" }),
        reason: new fields.StringField({ required: false, blank: true, initial: "deleted" })
      }), { required: false, initial: () => ({}) }),
      linkMigration: new fields.SchemaField({
        version: new fields.NumberField({ required: true, integer: true, min: 0, initial: 1 }),
        from: new fields.NumberField({ required: true, integer: true, min: 0, initial: 0 }),
        at: new fields.NumberField({ required: true, min: 0, initial: 0 }),
        by: new fields.StringField({ required: false, blank: true, initial: "" }),
        count: new fields.NumberField({ required: true, integer: true, min: 0, initial: 0 }),
        ids: new fields.ArrayField(new fields.StringField({ required: true }), {
          required: false, maxLength: 512, initial: []
        })
      }, { required: false, nullable: true, initial: null }),
      /**
       * Optional untouched-creation-template markers. Existing notes have no
       * metadata and therefore no placeholders; a slot is only visible while its
       * exact seed source remains in `body`.
       */
      template: new fields.SchemaField({
        id: new fields.StringField({
          required: true, choices: ["document", "profile"], initial: "document"
        }),
        slots: new fields.SchemaField({
          title: new fields.BooleanField({ initial: false }),
          image: new fields.BooleanField({ initial: false }),
          annotation: new fields.BooleanField({ initial: false })
        }, { required: true, initial: () => ({}) })
      }, { required: false, nullable: true, initial: null }),
      /**
       * Optional creation-entry provenance. This is metadata for future preset
       * grouping only: never a renderer selector or content field. StringField has
       * no pattern/max options, so the shared slug rule is enforced by the validator.
       */
      creationTypeId: new fields.StringField({
        required: false,
        nullable: true,
        initial: null,
        blank: false,
        validate: value => value === null || value === undefined
          || (typeof value === "string"
            && value.length <= 80
            && CREATION_TYPE_ID_PATTERN.test(value))
      }),
      authorId: new fields.StringField({ required: true }),
      createdAt: new fields.NumberField({ required: true }),
      updatedAt: new fields.NumberField({ required: true }),
      deleted: new fields.SchemaField({
        at: new fields.NumberField({ required: true }),
        by: new fields.StringField({ required: true }),
        undoId: new fields.StringField({ required: false, nullable: true, initial: null }),
        lastCard: new fields.ObjectField({ required: false })
      }, { required: false, nullable: true, initial: null }),
      /**
       * Idempotency receipt for the autosave that produced `body`/`revision`.
       * `eventIds` carries paste/template event identities for activity dedupe.
       */
      lastSave: new fields.SchemaField({
        requestId: new fields.StringField({ required: true, blank: true, initial: "" }),
        clientSessionId: new fields.StringField({ required: true, blank: true, initial: "" }),
        sequence: new fields.NumberField({ required: true, integer: true, min: 0, initial: 0 }),
        revision: new fields.NumberField({ required: true, integer: true, min: 0, initial: 0 }),
        bodyHash: new fields.StringField({ required: true, blank: true, initial: "" }),
        authorId: new fields.StringField({ required: false, blank: true, initial: "" }),
        at: new fields.NumberField({ required: true, initial: 0 }),
        eventIds: new fields.ArrayField(new fields.StringField({ required: true }),
          { required: false, maxLength: 32, initial: [] })
      }, { required: false, nullable: true, initial: null }),
      /** Bounded Markdown versions visible under this note page's existing ownership. */
      directHistory: new fields.TypedObjectField(new fields.SchemaField({
        id: new fields.StringField({ required: true }),
        body: new fields.StringField({ required: true, blank: true, trim: false }),
        revision: new fields.NumberField({ required: true, integer: true, min: 0 }),
        authorId: new fields.StringField({ required: true, blank: true }),
        at: new fields.NumberField({ required: true })
      }), { required: false, initial: {} }),
      /**
       * Bounded direct-mode recovery evidence. A routine successful save keeps one replaceable
       * claim per editor session; a stale/rejected attempt keeps a unique unresolved claim.
       * Because claims are keyed by a safe id, two concurrent whole-body writes cannot erase
       * each other's claim: the server merges different keys even when the body field itself is
       * last-write-wins. Claims are recovery evidence, not rendered content.
       */
      saveClaims: new fields.TypedObjectField(new fields.SchemaField({
        // Optional identity fields keep older session-only claims readable while routine claims
        // are keyed by session and stale claims are unique per save attempt.
        id: new fields.StringField({ required: false, blank: true, initial: "" }),
        requestId: new fields.StringField({ required: true, blank: true, initial: "" }),
        clientSessionId: new fields.StringField({ required: true, blank: true, initial: "" }),
        sequence: new fields.NumberField({ required: false, integer: true, min: 0, initial: 0 }),
        baseRevision: new fields.NumberField({ required: true, integer: true, min: 0, initial: 0 }),
        revision: new fields.NumberField({ required: true, integer: true, min: 0, initial: 0 }),
        bodyHash: new fields.StringField({ required: true, blank: true, initial: "" }),
        body: new fields.StringField({ required: true, blank: true, initial: "", trim: false }),
        authorId: new fields.StringField({ required: true, blank: true, initial: "" }),
        at: new fields.NumberField({ required: true, initial: 0 }),
        outcome: new fields.StringField({
          required: false, blank: true, initial: "saved",
          validate: value => value === "" || value === "saved" || value === "stale"
        }),
        /** True for the one replaceable successful-save claim owned by that session. */
        routine: new fields.BooleanField({ required: false, initial: false }),
        /** UTF-8 byte length of `body`, used by the per-page byte budget. */
        bodyBytes: new fields.NumberField({ required: false, integer: true, min: 0, initial: 0 }),
        /** A stale/rejected body stays unresolved until explicitly resolved below. */
        unresolved: new fields.BooleanField({ required: false, initial: false }),
        resolvedAt: new fields.NumberField({
          required: false, nullable: true, integer: true, min: 0, initial: null
        }),
        resolvedBy: new fields.StringField({ required: false, blank: true, initial: "" }),
        resolution: new fields.StringField({
          required: false, blank: true, initial: "",
          validate: value => value === "" || value === "restored" || value === "dismissed"
            || value === "savedAsNote"
        }),
        /** Pre-contract resolution marker; read as resolved but no longer written. */
        recoveredAt: new fields.NumberField({
          required: false, nullable: true, integer: true, min: 0, initial: null
        })
      }), { required: false, initial: () => ({}) })
    };
  }
}
