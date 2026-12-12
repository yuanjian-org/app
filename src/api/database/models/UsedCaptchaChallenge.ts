import { AllowNull, Column, Model, Table, Unique } from "sequelize-typescript";
import { DATE, TEXT } from "sequelize";

@Table
export default class UsedCaptchaChallenge extends Model {
  @Unique
  @AllowNull(false)
  @Column(TEXT)
  challengeId: string;

  @AllowNull(false)
  @Column(DATE)
  expiresAt: Date;
}
