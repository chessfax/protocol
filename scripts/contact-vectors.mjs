// Writes vectors/contacts-v3.2.json: v3.2's Contact derivation (P-256 ECDH, HKDF-SHA256, the
// Contact Invite ids) and the contactKey values a Relay and a phone accept or refuse.
// `node scripts/contact-vectors.mjs` writes the file; `--check` fails if the file differs.
import { createECDH, createHash, createHmac, hkdfSync } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const OUT = new URL("../vectors/contacts-v3.2.json", import.meta.url);
const P = BigInt("0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff");
const B = BigInt("0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b");
const INFO_PREFIX = "chessfax-contact-3.2";
const IDS = 3;

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const hex = (buf) => Buffer.from(buf).toString("hex");

/** A fixed private key: SHA-256 of a label, which for these labels is below the group order. */
function keyPair(label) {
  const d = createHash("sha256").update(`chessfax contact vector ${label}`).digest();
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(d);
  return { privateKey: hex(d), contactKey: b64u(ecdh.getPublicKey(null, "uncompressed")), ecdh };
}

/** The phone's derivation, from its own key pair and the other Seat's contactKey. */
function derive(own, otherKey) {
  const z = own.ecdh.computeSecret(Buffer.from(otherKey, "base64url"));
  const [lo, hi] = [own.contactKey, otherKey].sort();
  const info = `${INFO_PREFIX}.${lo}.${hi}`;
  const secret = Buffer.from(hkdfSync("sha256", z, Buffer.alloc(0), Buffer.from(info, "ascii"), 32));
  const ids = [];
  for (let n = 1; n <= IDS; n++) ids.push({ n, id: createHmac("sha256", secret).update(String(n), "ascii").digest("hex") });
  return { z: hex(z), info, secret: hex(secret), ids };
}

/** Whether a phone takes [key] as a P-256 point: canonical unpadded base64url of 0x04 || X || Y, on the curve. */
function phoneAccepts(key) {
  if (!relayAccepts(key)) return false;
  const raw = Buffer.from(key, "base64url");
  const x = BigInt(`0x${hex(raw.subarray(1, 33))}`);
  const y = BigInt(`0x${hex(raw.subarray(33, 65))}`);
  if (x >= P || y >= P) return false;
  const mod = (v) => ((v % P) + P) % P;
  return mod(y * y) === mod(x * x * x - 3n * x + B);
}

/** The Relay's format check: 87 base64url characters that decode, canonically, to 65 bytes starting 0x04. */
function relayAccepts(key) {
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]{87}$/.test(key)) return false;
  const raw = Buffer.from(key, "base64url");
  return raw.length === 65 && raw[0] === 4 && b64u(raw) === key;
}

const modPow = (b, e, m) => {
  let r = 1n;
  for (b %= m; e > 0n; e >>= 1n, b = (b * b) % m) if (e & 1n) r = (r * b) % m;
  return r;
};

/** A key whose X is x0 + p for a point (x0, y) on the curve: on the curve only if X is reduced mod p first. */
function unreducedKey() {
  for (let x0 = 1n; ; x0++) {
    const rhs = (((x0 * x0 * x0 - 3n * x0 + B) % P) + P) % P;
    const y = modPow(rhs, (P + 1n) / 4n, P);
    if ((y * y) % P !== rhs) continue;
    const big = (v) => Buffer.from(v.toString(16).padStart(64, "0"), "hex");
    return b64u(Buffer.concat([Buffer.from([4]), big(x0 + P), big(y)]));
  }
}

function withByte(key, i, value) {
  const raw = Buffer.from(key, "base64url");
  raw[i] = value;
  return b64u(raw);
}

/** Whether sorting the two keys as ASCII strings and as decoded bytes gives different orders. */
const ordersDisagree = (k1, k2) => (k1 < k2) !== (Buffer.compare(Buffer.from(k1, "base64url"), Buffer.from(k2, "base64url")) < 0);

/** The first labelled pair i = 1, 2, ... ("<tag>-a<i>", "<tag>-b<i>") that [wanted] accepts. */
function search(tag, wanted) {
  for (let i = 1; ; i++) {
    const a = keyPair(`${tag}-a${i}`);
    const b = keyPair(`${tag}-b${i}`);
    if (wanted(a, b)) return [a, b];
  }
}

function build() {
  const pairs = [["a1", "b1"], ["a2", "b2"], ["a3", "b3"]].map(([a, b]) => [keyPair(a), keyPair(b)]);
  pairs.push(search("order", (a, b) => ordersDisagree(a.contactKey, b.contactKey)));
  pairs.push(search("z0", (a, b) => a.ecdh.computeSecret(Buffer.from(b.contactKey, "base64url"))[0] === 0));
  const keyBytes = (k) => Buffer.from(k.contactKey, "base64url");
  pairs.push(search("coordinate0", (a) => keyBytes(a)[1] === 0 || keyBytes(a)[33] === 0));
  const derivation = pairs.map(([a, b], i) => {
    const fromA = derive(a, b.contactKey);
    const fromB = derive(b, a.contactKey);
    if (JSON.stringify(fromA) !== JSON.stringify(fromB)) throw new Error(`pair ${i + 1}: the two phones disagree`);
    return {
      name: ["pair_1", "pair_2", "pair_3", "ascii_order_is_not_byte_order", "z_starts_with_zero", "coordinate_starts_with_zero"][i],
      white: { privateKey: a.privateKey, contactKey: a.contactKey },
      black: { privateKey: b.privateKey, contactKey: b.contactKey },
      ...fromA,
    };
  });
  if (!derivation.some((d) => d.white.contactKey > d.black.contactKey)) throw new Error("no pair where Black's key sorts first");
  if (!derivation.some((d) => ordersDisagree(d.white.contactKey, d.black.contactKey))) throw new Error("no pair whose ASCII and byte orders disagree");
  if (!derivation.some((d) => d.z.startsWith("00"))) throw new Error("no pair whose z starts with a zero byte");

  const good = pairs[0][0].contactKey;
  const notReduced = unreducedKey();
  const raw = Buffer.from(good, "base64url");
  const offCurve = withByte(good, 64, raw[64] ^ 1);
  const xTooBig = b64u(Buffer.concat([Buffer.from([4]), Buffer.alloc(32, 0xff), raw.subarray(33)]));
  const compressed = b64u(Buffer.concat([Buffer.from([2 + (raw[64] & 1)]), raw.subarray(1, 33)]));
  const lastChar = good.at(-1);
  const nonCanonical = good.slice(0, -1) + "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"[
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".indexOf(lastChar) + 1];
  const keys = [
    { name: "valid", contactKey: good },
    { name: "valid_other", contactKey: pairs[0][1].contactKey },
    { name: "off_curve", contactKey: offCurve },
    { name: "x_not_below_p", contactKey: xTooBig },
    { name: "x_not_reduced", contactKey: notReduced },
    { name: "prefix_not_04", contactKey: withByte(good, 0, 6) },
    { name: "compressed_point", contactKey: compressed },
    { name: "too_short", contactKey: good.slice(0, 86) },
    { name: "too_long", contactKey: `${good}A` },
    { name: "padded", contactKey: `${good}=` },
    { name: "standard_base64", contactKey: Buffer.from(good, "base64url").toString("base64").replace(/=+$/, "") },
    { name: "non_canonical_last_character", contactKey: nonCanonical },
    { name: "v2_half", contactKey: b64u(createHash("sha256").update("a v2 contact half").digest()) },
  ].map((k) => ({ ...k, relay: relayAccepts(k.contactKey) ? "accept" : "400", phone: phoneAccepts(k.contactKey) ? "accept" : "refuse" }));
  for (const k of keys) if (k.name.startsWith("valid") !== (k.phone === "accept")) throw new Error(`key ${k.name}: phone ${k.phone}`);

  const other = pairs[0][1].contactKey;
  const offer = (fields) => ({ kind: "contactOffer", ...fields });
  const appends = [
    { name: "offer_with_contact_key", stored: [], append: offer({ contactKey: good }), expect: { status: 201 } },
    { name: "offer_with_both_fields", stored: [], append: offer({ contactKey: good, contact: keys.find((k) => k.name === "v2_half").contactKey }), expect: { status: 400, code: "bad_request" } },
    { name: "offer_with_neither_field", stored: [], append: offer({}), expect: { status: 400, code: "bad_request" } },
    { name: "contact_key_on_a_draw_offer", stored: [], append: { kind: "drawOffer", contactKey: good }, expect: { status: 400, code: "bad_request" } },
    { name: "contact_key_off_curve_stored", stored: [], append: offer({ contactKey: keys.find((k) => k.name === "off_curve").contactKey }), expect: { status: 201 } },
    { name: "contact_key_padded", stored: [], append: offer({ contactKey: `${good}=` }), expect: { status: 400, code: "bad_request" } },
    { name: "second_offer_same_seat", stored: [offer({ contactKey: good })], append: offer({ contactKey: other }), newSeq: true, expect: { status: 409, code: "contact_already_offered" } },
    { name: "key_offer_after_v2_half", stored: [offer({ contact: keys.find((k) => k.name === "v2_half").contactKey })], append: offer({ contactKey: good }), newSeq: true, expect: { status: 409, code: "contact_already_offered" } },
    { name: "retry_same_key", stored: [offer({ contactKey: good })], append: offer({ contactKey: good }), expect: { status: 200 } },
    { name: "retry_after_forgetting", stored: [offer({ contactForgotten: true })], append: offer({ contactKey: good }), expect: { status: 200 } },
    { name: "retry_with_another_key", stored: [offer({ contactKey: good })], append: offer({ contactKey: other }), expect: { status: 409, code: "seq_conflict" } },
  ];

  return {
    description:
      "Protocol v3.2 Contacts: each Seat's contactKey (P-256 public key, SEC1 uncompressed, unpadded base64url), the ECDH output z (X coordinate, 32 bytes), the HKDF-SHA256 info and contact secret, and the first Contact Invite ids. 'keys' lists contactKey values with the Relay's format check ('accept' or '400') and the phone's ('accept' or 'refuse'); a phone also refuses a contactKey equal to its own. Written by scripts/contact-vectors.mjs.",
    curve: "P-256",
    kdf: { hash: "SHA-256", salt: "", infoPrefix: INFO_PREFIX, length: 32 },
    derivation,
    keys,
    appendsDescription:
      "Appends by one Seat of a started v2 or v3 Game to a Relay that serves 3.2. 'stored' lists that Seat's entries already in the log (as a read would return them); the append takes the stored offer's seq when 'newSeq' is absent and stored is not empty (a retry), else the next seq.",
    appends,
  };
}

const text = `${JSON.stringify(build(), null, 2)}\n`;
if (process.argv.includes("--check")) {
  if (readFileSync(OUT, "utf8") !== text) {
    console.error("vectors/contacts-v3.2.json differs from scripts/contact-vectors.mjs's output");
    process.exit(1);
  }
  console.log("contacts-v3.2.json matches its generator");
} else {
  writeFileSync(OUT, text);
  console.log(`wrote ${OUT.pathname}`);
}
