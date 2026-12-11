import { isAbsolute, relative, resolve, sep } from 'node:path';
import { BackupRecoveryKeys, BackupRecoveryKeysController } from './backup-recovery-keys';
import { AdminBackupController } from './admin-backup.controller';
import { BackupLifecycle } from './backup-lifecycle';
import { CustomerBackupDownload, CustomerBackupDownloadController } from './customer-backup-download';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LicensesModule } from '../licenses/licenses.module';
import { BackupTransferController } from './backup-transfer.controller';
import { BACKUP_STORAGE, BackupTransferService } from './backup-transfer.service';
import { PrivateBackupStorage } from './private-backup-storage';

@Module({
  imports: [LicensesModule],
  controllers: [BackupTransferController, CustomerBackupDownloadController, AdminBackupController, BackupRecoveryKeysController],
  providers: [
    BackupTransferService,
    CustomerBackupDownload,
    BackupLifecycle,
    BackupRecoveryKeys,
    {
      provide: BACKUP_STORAGE,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const root = config.get<string>('PRIVATE_BACKUP_DIRECTORY');
        if (!root) return null;
        const receipts = resolve(config.get<string>('RECEIPTS_DIR', 'storage/receipts'));
        const offset = relative(receipts, resolve(root));
        if (!offset || (!isAbsolute(offset) && offset !== '..' && !offset.startsWith('..' + sep)))
          throw new Error('The private backup directory must be outside receipt storage.');
        return new PrivateBackupStorage(root);
      },
    },
  ],
  exports: [BACKUP_STORAGE],
})
export class BackupTransferModule {}
