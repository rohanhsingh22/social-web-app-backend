import { IsIn } from 'class-validator';
import { HOME_CLIENT_EVENTS, type HomeClientEvent } from '../home.constants';

export class RecordHomeEventDto {
  @IsIn(HOME_CLIENT_EVENTS)
  event: HomeClientEvent;
}
