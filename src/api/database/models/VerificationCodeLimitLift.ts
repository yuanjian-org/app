import {
  AllowNull,
  Column,
  Model,
  PrimaryKey,
  Table,
} from "sequelize-typescript";
import { DATE, TEXT } from "sequelize";
import ZodColumn from "../modelHelpers/ZodColumn";
import {
  LimitChannel,
  LimitScope,
  LimitWindow,
  zLimitChannel,
  zLimitScope,
  zLimitWindow,
} from "../../../shared/VerificationCodeLimit";

/**
 * Active temporary admin lifts on verification code send limits. Each row
 * lifts the limit identified by (scope, channel, subject, window) until
 * `expiresAt`, after which enforcement automatically resumes.
 */
@Table({
  updatedAt: false,
  indexes: [{ fields: ["expiresAt"] }],
})
export default class VerificationCodeLimitLift extends Model {
  @PrimaryKey
  @AllowNull(false)
  @ZodColumn(TEXT, zLimitScope)
  scope: LimitScope;

  @PrimaryKey
  @AllowNull(false)
  @ZodColumn(TEXT, zLimitChannel)
  channel: LimitChannel;

  // Empty string for site-wide scopes; target phone/email or IP bucket for
  // scoped limits.
  @PrimaryKey
  @AllowNull(false)
  @Column(TEXT)
  subject: string;

  @PrimaryKey
  @AllowNull(false)
  @ZodColumn(TEXT, zLimitWindow)
  window: LimitWindow;

  @AllowNull(false)
  @Column(DATE)
  expiresAt: Date;
}
