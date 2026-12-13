import {
  AllowNull,
  Column,
  ForeignKey,
  Model,
  Table,
} from "sequelize-typescript";
import { DATE, TEXT, UUID } from "sequelize";
import User from "./User";

/**
 * Temporary admin overrides that lift a specific verification code send limit
 * until `expiresAt` (set to `now + windowDuration`), after which the limit is
 * automatically back in force. Expired rows are cleaned up by purgeOldData().
 */
@Table({
  indexes: [
    {
      unique: true,
      fields: ["scope", "channel", "subject", "window"],
    },
    { fields: ["expiresAt"] },
  ],
})
export default class VerificationCodeLimitLift extends Model {
  // "sms", "internationalSms", "email", "target", or "ip".
  @AllowNull(false)
  @Column(TEXT)
  scope: string;

  // "sms" or "email".
  @AllowNull(false)
  @Column(TEXT)
  channel: string;

  // "" for site-wide scopes, normalized phone/email for "target", or
  // normalized IP bucket for "ip".
  @AllowNull(false)
  @Column(TEXT)
  subject: string;

  // "hour", "day", or "month".
  @AllowNull(false)
  @Column(TEXT)
  window: string;

  @AllowNull(false)
  @Column(DATE)
  expiresAt: Date;

  @ForeignKey(() => User)
  @Column(UUID)
  liftedByUserId: string | null;
}
