import {
  AllowNull,
  Column,
  Default,
  Model,
  Table,
  Unique,
} from "sequelize-typescript";
import { DATE, INTEGER, TEXT } from "sequelize";

@Table
export default class LoginAttempt extends Model {
  @Unique
  @AllowNull(false)
  @Column(TEXT)
  key: string;

  @Default(0)
  @AllowNull(false)
  @Column(INTEGER)
  count: number;

  @AllowNull(false)
  @Column(DATE)
  windowStartedAt: Date;
}
