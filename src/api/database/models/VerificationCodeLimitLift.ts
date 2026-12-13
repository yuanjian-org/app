import {
  AllowNull,
  Column,
  Model,
  PrimaryKey,
  Table,
} from "sequelize-typescript";
import { DATE, TEXT } from "sequelize";

/**
 * Active temporary admin lifts on verification code send limits. Each row
 * lifts the limit identified by `key` until `expiresAt`, after which
 * enforcement automatically resumes.
 */
@Table({
  updatedAt: false,
  indexes: [{ fields: ["expiresAt"] }],
})
export default class VerificationCodeLimitLift extends Model {
  @PrimaryKey
  @AllowNull(false)
  @Column(TEXT)
  key: string;

  @AllowNull(false)
  @Column(DATE)
  expiresAt: Date;
}
