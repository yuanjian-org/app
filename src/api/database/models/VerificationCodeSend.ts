import { Column, Table, Model, AllowNull } from "sequelize-typescript";
import { BOOLEAN, TEXT } from "sequelize";

/**
 * One row per user-initiated verification code (OTP) sent via SMS or email.
 * Used to enforce sliding-window send limits that protect the SMS and email
 * quotas. Outbound system notifications are not recorded here. Rows older than
 * 2 days are purged by purgeOldData().
 */
@Table({
  updatedAt: false,
  indexes: [{ fields: ["channel", "createdAt"] }, { fields: ["createdAt"] }],
})
export default class VerificationCodeSend extends Model {
  // "sms" or "email".
  @AllowNull(false)
  @Column(TEXT)
  channel: string;

  // Whether the SMS was sent to a non-China phone number.
  @AllowNull(false)
  @Column(BOOLEAN)
  international: boolean;

  // SHA-256 of the channel and normalized phone number or email address, so
  // the table holds no plaintext contact info and keys have bounded length.
  @AllowNull(false)
  @Column(TEXT)
  targetKey: string;

  // Client IP bucket from normalizeIp(), or null if unknown.
  @Column(TEXT)
  ipKey: string | null;
}
