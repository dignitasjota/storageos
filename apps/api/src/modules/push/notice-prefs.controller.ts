import { Body, Controller, Get, Patch } from '@nestjs/common';
import { UpdateNoticePrefsSchema, type MyNoticePrefsDto } from '@storageos/shared';
import { createZodDto } from 'nestjs-zod';

import {
  type AuthenticatedUser,
  CurrentUser,
} from '../../common/decorators/current-user.decorator';

import { NoticePrefsService } from './notice-prefs.service';

class UpdateNoticePrefsDto extends createZodDto(UpdateNoticePrefsSchema) {}

/** Los avisos de cada usuario (perfil); no hace falta permiso especial. */
@Controller('me/notification-prefs')
export class NoticePrefsController {
  constructor(private readonly prefs: NoticePrefsService) {}

  @Get()
  get(@CurrentUser() user: AuthenticatedUser): Promise<MyNoticePrefsDto> {
    return this.prefs.get(user.tenantId, user.sub);
  }

  @Patch()
  update(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: UpdateNoticePrefsDto,
  ): Promise<MyNoticePrefsDto> {
    return this.prefs.update(user.tenantId, user.sub, body);
  }
}
