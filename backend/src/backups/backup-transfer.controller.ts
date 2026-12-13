import {
  BadRequestException, Body, Controller, Delete, Get, Headers, HttpCode, Param,
  ParseIntPipe, ParseUUIDPipe, Post, Put, Req, UnauthorizedException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsIn, IsInt, IsOptional, IsUUID, Matches, MaxLength, Min, MinLength } from 'class-validator';
import type { Request } from 'express';
import { Public } from '../common/decorators';
import { BackupInitialization, BackupTransferService } from './backup-transfer.service';

class InitializeBackupDto implements BackupInitialization {
  @IsUUID('4') backupId!: string;
  @IsUUID('4') companyId!: string;
  @IsOptional() @IsUUID('4') recoveryKeyId?: string;
  @IsOptional() @IsIn(["manual", "automatic"]) backupType?: string;
  @IsInt() @Min(1) sizeBytes!: number;
  @Matches(/^[0-9a-f]{64}$/) sha256!: string;
  @MinLength(1) @MaxLength(40) applicationVersion!: string;
  @MinLength(1) @MaxLength(128) schemaVersion!: string;
}

@Controller('backups/uploads')
@Public()
@Throttle({ default: { limit: 150, ttl: 60_000 } })
export class BackupTransferController {
  constructor(private readonly transfer: BackupTransferService) {}

  @Get('policy')
  policy(@Req() request: Request) {
    return this.transfer.policy(this.credentials(request));
  }

  @Post('init')
  initialize(@Req() request: Request, @Body() input: InitializeBackupDto) {
    return this.transfer.initialize(this.credentials(request), input);
  }

  @Get(':uploadId/status')
  status(@Req() request: Request, @Param('uploadId', new ParseUUIDPipe({ version: '4' })) id: string) {
    return this.transfer.status(this.credentials(request), id);
  }

  @Put(':uploadId/parts/:part')
  @HttpCode(204)
  async putPart(
    @Req() request: Request,
    @Param('uploadId', new ParseUUIDPipe({ version: '4' })) id: string,
    @Param('part', ParseIntPipe) part: number,
    @Headers('content-type') contentType?: string,
  ) {
    if (contentType !== 'application/octet-stream') throw new BadRequestException('Expected a binary upload part.');
    const cancellation = new AbortController();
    const abort = () => cancellation.abort();
    request.once('aborted', abort);
    try {
      await this.transfer.putPart(this.credentials(request), id, part, request,
        AbortSignal.any([cancellation.signal, AbortSignal.timeout(45_000)]));
    } finally {
      request.off('aborted', abort);
    }
  }

  @Post(':uploadId/complete')
  @HttpCode(200)
  complete(@Req() request: Request, @Param('uploadId', new ParseUUIDPipe({ version: '4' })) id: string) {
    return this.transfer.complete(this.credentials(request), id);
  }

  @Delete(':uploadId')
  @HttpCode(204)
  cancel(@Req() request: Request, @Param('uploadId', new ParseUUIDPipe({ version: '4' })) id: string) {
    return this.transfer.cancel(this.credentials(request), id);
  }

  private credentials(request: Request) {
    const licenseKey = request.header('x-pms-license-key');
    const fingerprint = request.header('x-pms-server-fingerprint');
    if (!licenseKey || licenseKey.length > 64 || !fingerprint || fingerprint.length > 128)
      throw new UnauthorizedException('Company installation credentials are required.');
    return { licenseKey, fingerprint };
  }
}
