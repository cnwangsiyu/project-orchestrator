export const quotaLimitMatch = text => /(Daily|Hourly) Limits exceeded\. Resets at (\d{4}-\d\d-\d\dT[\d:.]+Z?)/i.exec(text);

export const quotaLimitRecord = (match, seenAt = Date.now()) => {
  const resetsAt = Date.parse(match?.[2]);
  return Number.isFinite(resetsAt) ? { kind: match[1].toLowerCase(), resetsAt, seenAt } : null;
};
