// The installed Mac approver displays the exact message it signs in the OS authentication panel.
export function enrollmentMessage(comparison, timestamp) {
  if (!/^[a-f0-9]{64}$/.test(comparison) || !Number.isSafeInteger(timestamp)) {
    throw Error("Invalid enrollment");
  }
  const code = comparison.slice(0, 16).match(/.{4}/g).join(" ");
  return `Pair an iPhone passkey to approve ANY one-time Gaddi action, including payments and sends. Confirm only if Chrome on YOUR iPhone shows code ${code}. Enrollment: ${comparison}. Time: ${timestamp}.`;
}
