import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, GetCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';

// Secrets handed to the browser are random and only their SHA-256 is stored, so a leaked
// table dump can't be replayed. Short-lived items live in the OAuth state table, whose
// `ttl` attribute DynamoDB expires; TTL deletion is lazy, so expiry is also checked on read.

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true }
});

const ORCID_STATE_TTL_SECONDS = 10 * 60;
// Time allowed between finishing ORCID login and finishing Bluesky login
export const VERIFICATION_ID_TTL_SECONDS = 30 * 60;
// How long the browser can add/update/remove labels before re-verifying
export const LABEL_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;

export const newSecret = () => randomBytes(32).toString('base64url');
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const nowSeconds = () => Math.floor(Date.now() / 1000);

export function hashesEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'hex');
  const bBuf = Buffer.from(b, 'hex');
  return aBuf.length > 0 && aBuf.length === bBuf.length && timingSafeEqual(aBuf, bBuf);
}

// Atomically delete an item and return it, so a secret can only be used once
async function consumeStateItem(key: string): Promise<Record<string, any> | undefined> {
  try {
    const result = await docClient.send(new DeleteCommand({
      TableName: process.env.OAUTH_STATE_TABLE,
      Key: { key },
      ConditionExpression: 'attribute_exists(#k)',
      ExpressionAttributeNames: { '#k': 'key' },
      ReturnValues: 'ALL_OLD'
    }));
    const item = result.Attributes;
    return item && item.ttl > nowSeconds() ? item : undefined;
  } catch (error: any) {
    if (error?.name === 'ConditionalCheckFailedException') return undefined;
    throw error;
  }
}

export async function saveOrcidState(state: string): Promise<void> {
  await docClient.send(new PutCommand({
    TableName: process.env.OAUTH_STATE_TABLE,
    Item: { key: `orcid-state#${sha256(state)}`, ttl: nowSeconds() + ORCID_STATE_TTL_SECONDS }
  }));
}

export async function consumeOrcidState(state: string): Promise<boolean> {
  return !!(await consumeStateItem(`orcid-state#${sha256(state)}`));
}

// Minted by the ORCID callback; proves the holder just logged in as this ORCID iD
export async function createVerificationId(orcidId: string): Promise<string> {
  const verificationId = newSecret();
  await docClient.send(new PutCommand({
    TableName: process.env.OAUTH_STATE_TABLE,
    Item: {
      key: `verification#${sha256(verificationId)}`,
      orcidId,
      ttl: nowSeconds() + VERIFICATION_ID_TTL_SECONDS
    }
  }));
  return verificationId;
}

export async function lookupVerificationId(
  verificationId: string
): Promise<{ orcidId: string; idHash: string } | undefined> {
  const idHash = sha256(verificationId);
  const result = await docClient.send(new GetCommand({
    TableName: process.env.OAUTH_STATE_TABLE,
    Key: { key: `verification#${idHash}` }
  }));
  const item = result.Item;
  if (!item || !(item.ttl > nowSeconds())) return undefined;
  return { orcidId: item.orcidId, idHash };
}

export async function consumeVerificationIdHash(idHash: string): Promise<string | undefined> {
  const item = await consumeStateItem(`verification#${idHash}`);
  return item?.orcidId;
}

export async function getVerificationRecord(orcidId: string): Promise<Record<string, any> | undefined> {
  const result = await docClient.send(new GetCommand({
    TableName: process.env.VERIFICATION_TABLE,
    Key: { orcidId }
  }));
  return result.Item;
}

// Label tokens are `<orcidId>.<secret>`: the ORCID iD (public) locates the record, and the
// record holds the hash of the whole token. Re-verifying replaces the hash, revoking old tokens.
export function newLabelToken(orcidId: string): { labelToken: string; labelTokenHash: string; labelTokenExpiresAt: number } {
  const labelToken = `${orcidId}.${newSecret()}`;
  return {
    labelToken,
    labelTokenHash: sha256(labelToken),
    labelTokenExpiresAt: nowSeconds() + LABEL_TOKEN_TTL_SECONDS
  };
}

export async function verifyLabelToken(labelToken: string): Promise<Record<string, any> | undefined> {
  const separator = labelToken.indexOf('.');
  if (separator <= 0) return undefined;
  const record = await getVerificationRecord(labelToken.slice(0, separator));
  if (
    !record ||
    record.verification_status !== 'verified' ||
    !record.blueskyDid ||
    typeof record.labelTokenHash !== 'string' ||
    !(record.labelTokenExpiresAt > nowSeconds()) ||
    !hashesEqual(sha256(labelToken), record.labelTokenHash)
  ) {
    return undefined;
  }
  return record;
}

export interface LabelInputs {
  numPublications: number;
  firstPubYear?: number;
  lastPubYear?: number;
}

// Label inputs come only from the ORCID data the server fetched itself
export function computeLabelInputs(record: Record<string, any>): LabelInputs {
  const works = record.works || {};
  const maxYear = new Date().getUTCFullYear() + 1;
  const years: number[] = (Array.isArray(works.publicationYears) ? works.publicationYears : [])
    .map(Number)
    .filter((year: number) => Number.isInteger(year) && year >= 1900 && year <= maxYear);
  return {
    numPublications: Number(works.num_publications) || 0,
    firstPubYear: years.length ? Math.min(...years) : undefined,
    lastPubYear: years.length ? Math.max(...years) : undefined
  };
}

// Mirrors label_handler.py so the UI can preview exactly what will be emitted
export function labelValues(inputs: LabelInputs): string[] {
  const labels: string[] = [];
  const count = inputs.numPublications;
  if (count) {
    if (count >= 250) labels.push('publications-gte-twofifty');
    else if (count >= 100) labels.push('publications-onehundred-twofifty');
    else if (count >= 50) labels.push('publications-fifty-ninetynine');
    else if (count >= 10) labels.push('publications-ten-fortynine');
    else labels.push('publications-one-nine');
  }
  if (inputs.firstPubYear && inputs.lastPubYear) {
    const range = inputs.lastPubYear - inputs.firstPubYear;
    if (range >= 20) labels.push('publication-years-gte-twenty');
    else if (range >= 10) labels.push('publication-years-ten-nineteen');
    else if (range >= 5) labels.push('publication-years-five-nine');
    else labels.push('publication-years-zero-four');
  }
  labels.push('verified-scientist');
  return labels;
}

// What the frontend may display; never includes token hashes
export function publicSummary(record: Record<string, any>, includeBluesky: boolean) {
  const works = record.works || {};
  const inputs = computeLabelInputs(record);
  return {
    orcidId: record.orcidId,
    name: record.name || '',
    institutions: Array.isArray(record.institutions) ? record.institutions : [],
    numPublications: inputs.numPublications,
    publicationYears: Array.isArray(works.publicationYears) ? works.publicationYears : [],
    publicationTypes: Array.isArray(works.publicationTypes) ? works.publicationTypes : [],
    publicationTitles: Array.isArray(works.publicationTitles) ? works.publicationTitles : [],
    publicationJournals: Array.isArray(works.publicationJournals) ? works.publicationJournals : [],
    status: record.verification_status,
    labels: labelValues(inputs),
    ...(includeBluesky ? { handle: record.blueskyHandle, did: record.blueskyDid } : {})
  };
}
