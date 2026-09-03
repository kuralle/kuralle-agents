/** `MERCHANT_REQUIRE_HOST_APPROVAL=0` lets an approval typed in chat apply a change (the
 *  apply tool then pauses on a Kuralle approval interrupt); by default the preview card's
 *  approve route applies it. */
export function hostApprovalDefault(): boolean {
  return process.env.MERCHANT_REQUIRE_HOST_APPROVAL !== '0';
}
