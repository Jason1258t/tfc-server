import { verify } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { canonicalReceiptJson } from './authority-consume-receipt.mjs';
import { HttpError } from './util.mjs';
import { validEngineeringEffect } from './engineering-scope.mjs';

const deny = () => { throw new HttpError(409, 'Engineering accepted-effect recovery held'); };
const exact = (v, keys) => v && typeof v === 'object' && !Array.isArray(v) && same(Object.keys(v).sort(), [...keys].sort());
const pos = (v) => Number.isSafeInteger(v) && v > 0;
const hex = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
function signature(key, message, encoded) {
  if (typeof encoded !== 'string' || encoded.length !== 88) deny();
  const bytes = Buffer.from(encoded,'base64');
  if (bytes.length!==64 || bytes.toString('base64')!==encoded || !verify(null,message,key,bytes)) deny();
}
export const recoveryWindowMs = 90000;
export function verifyEngineeringAcceptedRecovery({scope,operatorSignature,effectSignature}, {
  operatorKey,effectKey,binding,witness,engineeringScope,control,at=Date.now(),
}) {
  if (!exact(scope,['schema','kind','binding','invocation','artifactSha256','effect','issuedAt','validUntil']) ||
      scope.schema!==1 || scope.kind!=='engineering-accepted-recovery-v1' || !same(scope.binding,binding) ||
      scope.invocation!==witness.invocation || !hex(scope.artifactSha256) ||
      scope.artifactSha256!==witness.effect?.artifactSha256 || !same(scope.effect,witness.effect) ||
      !validEngineeringEffect(scope.effect,engineeringScope,scope.artifactSha256) ||
      !pos(scope.issuedAt) || !pos(scope.validUntil) || !pos(control.revoked_at) ||
      scope.issuedAt<control.revoked_at || scope.issuedAt>at || scope.validUntil<=at ||
      scope.validUntil-scope.issuedAt>recoveryWindowMs || !operatorKey || !effectKey || operatorKey.equals(effectKey)) deny();
  const message=Buffer.from(canonicalReceiptJson(scope));
  signature(operatorKey,message,operatorSignature);
  signature(effectKey,message,effectSignature);
  return true;
}
