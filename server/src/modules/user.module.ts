import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  Request,
  Injectable,
  OnModuleInit,
  Module,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectModel, MongooseModule } from '@nestjs/mongoose';
import { Model, Document, Types } from 'mongoose';
import { anonymousNameList } from 'src/config';
import { Public, Roles } from 'src/guards/jwt-auth.guard';
import { AiSetting, SetAiSettingDto } from 'shared/types/user';

// DTO
export class CreateUserDTO {
  readonly _id?: string;
  readonly username!: string;
  readonly password!: string;
}

export class UpdateUserSettingsDTO {
  readonly settings?: {
    playgroundSort?: string[];
    diet?: {
      standardCalories?: number;
      /** 每日代谢（kcal，默认 2000） */
      dailyMetabolism?: number;
      dietStartDate?: string | null;
      targetWeight?: number | null;
      /** 体重图纵轴上下限（默认 100/75） */
      weightMin?: number;
      weightMax?: number;
    };
    stock?: {
      chartWidth?: number;
      chartHeight?: number;
      /** 进度计算方式：linear=跌幅线性，ln=对数（默认），sigmoid=S 型曲线 */
      progressMethod?: 'linear' | 'ln' | 'sigmoid';
      /** K 线纵轴最低点：low=时间段最低价，zero=0 点（默认） */
      yMin?: 'low' | 'zero';
      /** 默认分组：无设置时视为「无分组」 */
      defaultGroup?: string;
      watchlist?: {
        symbol: string;
        name: string;
        type?: string;
        exchange?: string;
        currency?: string;
        addedAt?: number;
        group?: string;
      }[];
      /** 分组列表 */
      groups?: string[];
      tags?: string[];
      tooltipOffset?: { x?: number; y?: number };
      dataRange?: { day?: number; week?: number; month?: number };
    };
  };
}

export class UpdateUserRoleDTO {
  readonly role?: number;
}

// Interface
export interface User extends Document {
  readonly _id?: string;
  readonly username: string;
  password: string;
  passwordMd5?: boolean;
  readonly role?: number;
  readonly settings?: {
    playgroundSort?: string[];
    diet?: {
      standardCalories?: number;
      dailyMetabolism?: number;
      dietStartDate?: string | null;
      targetWeight?: number | null;
      weightMin?: number;
      weightMax?: number;
    };
    aiSetting?: AiSetting;
    stock?: {
      chartWidth?: number;
      chartHeight?: number;
      progressMethod?: 'linear' | 'ln' | 'sigmoid';
      yMin?: 'low' | 'zero';
      defaultGroup?: string;
      watchlist?: {
        symbol: string;
        name: string;
        type?: string;
        exchange?: string;
        currency?: string;
        addedAt?: number;
        group?: string;
      }[];
      groups?: string[];
      tags?: string[];
      tooltipOffset?: { x?: number; y?: number };
      dataRange?: { day?: number; week?: number; month?: number };
    };
  };
}

// Schema
import { Schema } from 'mongoose';
import { JwtStrategy } from 'src/guards/jwt.strategy';
import { md5 } from 'shared/md5';

export const UserSchema = new Schema({
  username: { type: String, required: true, unique: true },
  password: { type: String, required: true },
  /** true 表示 password 已是 MD5。启动迁移用它跳过已经迁过的用户，不靠哈希外形猜测。 */
  passwordMd5: { type: Boolean, default: false },
  role: { type: Number, default: 1 },
  settings: { type: Schema.Types.Mixed, default: {} },
});

// Service
@Injectable()
export class UserService implements OnModuleInit {
  anonymous!: User;
  constructor(@InjectModel('User') private readonly userModel: Model<User>) {}

  async onModuleInit() {
    const anonymous = await this.addUser(
      {
        _id: '62177473f69dac7cad7fe8e2',
        username: 'anonymous',
        password: 'anonymous',
      },
      true,
    );
    if (anonymous) {
      this.anonymous = anonymous;
    } else {
      const existingAnonymous = await this.getUserByName('anonymous');
      if (existingAnonymous) {
        this.anonymous = existingAnonymous;
      }
    }
    await this.migratePlaintextPasswords();
  }

  /** 把仍是明文的密码换成 MD5。passwordMd5 为 true 的不再处理。 */
  async migratePlaintextPasswords() {
    const users = await this.userModel.find({ passwordMd5: { $ne: true } }).exec();
    for (const user of users) {
      user.password = md5(user.password);
      user.passwordMd5 = true;
      await user.save();
    }
    if (users.length) {
      console.log(`migrated ${users.length} plaintext passwords to md5`);
    }
  }

  async getUserInfo(user: any): Promise<User> {
    const userInfo = await this.userModel
      .findById(user.userId)
      .select('-password')
      .exec();
    if (!userInfo) {
      throw new UnauthorizedException('User not found');
    }
    return userInfo;
  }

  /**
   * 标的目录改成全站一份之前，数据在管理员自己的 settings.stock 里。
   * 取标的最多的那个管理员，作为首次建档的来源。
   */
  async findStockCatalogSeed(): Promise<{
    watchlist: NonNullable<NonNullable<User['settings']>['stock']>['watchlist'];
    groups: string[];
    defaultGroup: string;
  } | null> {
    const admins = await this.userModel
      .find({ role: 3 })
      .select('settings.stock')
      .lean()
      .exec();
    let best: NonNullable<User['settings']>['stock'] | null = null;
    let bestCount = 0;
    for (const admin of admins) {
      const stock = (admin as { settings?: User['settings'] }).settings?.stock;
      const count = Array.isArray(stock?.watchlist) ? stock.watchlist.length : 0;
      if (count > bestCount) {
        best = stock;
        bestCount = count;
      }
    }
    if (!best || bestCount === 0) return null;
    return {
      watchlist: best.watchlist || [],
      groups: Array.isArray(best.groups) ? best.groups : [],
      defaultGroup: typeof best.defaultGroup === 'string' ? best.defaultGroup : '',
    };
  }

  async getUserByName(username: string): Promise<User | null> {
    const user = await this.userModel.findOne({ username: username }).exec();
    console.log('getUserByName', user);
    return user;
  }

  async addUser(
    createUserDTO: CreateUserDTO,
    addIfNotExist?: boolean,
    passwordAlreadyMd5 = false,
  ): Promise<User | null> {
    if (createUserDTO._id) {
      const byId = await this.userModel.findById(createUserDTO._id).exec();
      if (byId) {
        return byId;
      }
    }

    let res = await this.getUserByName(createUserDTO.username);
    if (res) {
      return addIfNotExist ? res : null;
    }

    const userData: any = {
      username: createUserDTO.username,
      password: createUserDTO.password,
      passwordMd5: passwordAlreadyMd5,
    };
    if (createUserDTO._id && Types.ObjectId.isValid(createUserDTO._id)) {
      userData._id = new Types.ObjectId(createUserDTO._id);
    }

    // 第一个“真实注册用户”自动成为管理员；anonymous 账号不计入。
    const realUserCount = await this.userModel.countDocuments({ username: { $ne: 'anonymous' } }).exec();
    if (createUserDTO.username !== 'anonymous' && realUserCount === 0) {
      userData.role = 3;
    }

    const newUser = new this.userModel(userData);
    return newUser.save();
  }

  async getAnonymousNameList(): Promise<string[]> {
    return anonymousNameList;
  }

  async updateUserSettings(user: any, payload: UpdateUserSettingsDTO): Promise<User | null> {
    const userId = user?.userId;
    const target = await this.userModel.findById(userId).exec();
    if (!target) {
      throw new UnauthorizedException('User not found');
    }

    const currentSettings =
      target.settings && typeof target.settings === 'object' ? { ...target.settings } : {};

    const nextSettings: any = { ...currentSettings };
    const incoming = payload?.settings || {};

    if (Array.isArray(incoming.playgroundSort)) {
      nextSettings.playgroundSort = incoming.playgroundSort
        .filter((item) => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => !!item);
    }

    if (incoming.diet) {
      nextSettings.diet = {
        ...(currentSettings.diet || {}),
        ...incoming.diet,
      };
    }

    if (incoming.stock && typeof incoming.stock === 'object') {
      const width = Number(incoming.stock.chartWidth);
      const height = Number(incoming.stock.chartHeight);
      const progressMethod = ['linear', 'ln', 'sigmoid'].includes(incoming.stock.progressMethod)
        ? incoming.stock.progressMethod
        : null;
      const yMin = ['low', 'zero'].includes(incoming.stock.yMin) ? incoming.stock.yMin : null;
      // 空串合法：表示把默认分组重置为「无分组」
      const defaultGroup =
        typeof incoming.stock.defaultGroup === 'string'
          ? incoming.stock.defaultGroup.trim().slice(0, 30)
          : null;
      const watchlist = Array.isArray(incoming.stock.watchlist)
        ? incoming.stock.watchlist
            .filter(
              (item) =>
                item &&
                typeof item.symbol === 'string' &&
                typeof item.name === 'string',
            )
            .map((item) => ({
              symbol: item.symbol,
              name: item.name,
              type: typeof item.type === 'string' ? item.type : '',
              exchange: typeof item.exchange === 'string' ? item.exchange : undefined,
              currency: typeof item.currency === 'string' ? item.currency : undefined,
              addedAt: Number.isFinite(Number(item.addedAt)) ? Number(item.addedAt) : undefined,
              group: typeof item.group === 'string' && item.group.trim() ? item.group.trim() : undefined,
            }))
            .slice(0, 200)
        : null;
      const groups = Array.isArray(incoming.stock.groups)
        ? Array.from(
            new Set(
              incoming.stock.groups
                .filter((g) => typeof g === 'string')
                .map((g) => g.trim())
                .filter(Boolean),
            ),
          ).slice(0, 50)
        : null;
      const tags = Array.isArray(incoming.stock.tags)
        ? incoming.stock.tags
            .filter((tag) => typeof tag === 'string')
            .map((tag) => tag.trim())
            .filter(Boolean)
            .slice(0, 30)
        : null;
      const offset = incoming.stock.tooltipOffset;
      const toNum = (v: unknown) => {
        const n = Number(v);
        return Number.isFinite(n) && v != null && v !== '' ? Math.round(n) : null;
      };
      const tooltipOffset =
        offset && typeof offset === 'object'
          ? { x: toNum(offset.x) ?? 20, y: toNum(offset.y) ?? 20 }
          : null;
      const dataRangeRaw = incoming.stock.dataRange;
      const clampRange = (v: unknown, def: number) => {
        const n = Number(v);
        return Number.isFinite(n) && v != null && v !== ''
          ? Math.min(800, Math.max(10, Math.round(n)))
          : def;
      };
      const dataRange =
        dataRangeRaw && typeof dataRangeRaw === 'object'
          ? {
              day: clampRange(dataRangeRaw.day, 60),
              week: clampRange(dataRangeRaw.week, 52),
              month: clampRange(dataRangeRaw.month, 120),
            }
          : null;
      nextSettings.stock = {
        ...(currentSettings.stock || {}),
        ...(Number.isFinite(width) && incoming.stock.chartWidth != null
          ? { chartWidth: Math.min(90, Math.max(10, Math.round(width))) }
          : {}),
        ...(Number.isFinite(height) && incoming.stock.chartHeight != null
          ? { chartHeight: Math.min(300, Math.max(40, Math.round(height))) }
          : {}),
        ...(progressMethod ? { progressMethod } : {}),
        ...(yMin ? { yMin } : {}),
        ...(defaultGroup !== null ? { defaultGroup } : {}),
        ...(watchlist ? { watchlist } : {}),
        ...(groups ? { groups } : {}),
        ...(tags ? { tags } : {}),
        ...(tooltipOffset ? { tooltipOffset } : {}),
        ...(dataRange ? { dataRange } : {}),
      };
    }

    (target as any).settings = nextSettings;
    await target.save();

    return await this.userModel.findById(userId).select('-password').exec();
  }

  async getAiSetting(user: any): Promise<{ aiSetting: AiSetting }> {
    const target = await this.userModel.findById(user?.userId).select('settings').exec();
    if (!target) {
      throw new UnauthorizedException('User not found');
    }
    const settings: any =
      target.settings && typeof target.settings === 'object' ? target.settings : {};
    return { aiSetting: settings.aiSetting || {} };
  }

  async setAiSetting(user: any, dto: SetAiSettingDto): Promise<{ aiSetting: AiSetting }> {
    const userId = user?.userId;
    const target = await this.userModel.findById(userId).exec();
    if (!target) {
      throw new UnauthorizedException('User not found');
    }

    const currentSettings: any =
      target.settings && typeof target.settings === 'object' ? { ...target.settings } : {};
    const currentAi: AiSetting =
      currentSettings.aiSetting && typeof currentSettings.aiSetting === 'object'
        ? currentSettings.aiSetting
        : {};

    const nextAi: AiSetting = { ...currentAi };
    if (typeof dto?.geminiKey === 'string') {
      nextAi.geminiKey = dto.geminiKey.trim();
    }
    if (
      dto?.provider === 'gemini' ||
      dto?.provider === 'deepseek' ||
      dto?.provider === 'agy'
    ) {
      nextAi.provider = dto.provider;
    }

    currentSettings.aiSetting = nextAi;
    (target as any).settings = currentSettings;
    await target.save();

    return { aiSetting: nextAi };
  }

  async listUsers(): Promise<User[]> {
    return await this.userModel
      .find({})
      .select('_id username role settings')
      .sort({ _id: 1 })
      .lean()
      .exec();
  }

  async updateUserRole(operator: any, userId: string, payload: UpdateUserRoleDTO): Promise<User | null> {
    const target = await this.userModel.findById(userId).exec();
    if (!target) {
      throw new UnauthorizedException('User not found');
    }

    if (`${target._id}` === `${operator?.userId}`) {
      throw new ForbiddenException('Cannot change role of current user');
    }

    const role = Number(payload?.role);
    if (![1, 3].includes(role)) {
      throw new ForbiddenException('Role must be 1 or 3');
    }

    (target as any).role = role;
    await target.save();

    return await this.userModel
      .findById(userId)
      .select('_id username role settings')
      .lean()
      .exec();
  }

  async deleteUser(operator: any, userId: string): Promise<void> {
    if (`${operator?.userId}` === `${userId}`) {
      throw new ForbiddenException('Cannot delete current user');
    }

    const target = await this.userModel.findById(userId).exec();
    if (!target) {
      throw new UnauthorizedException('User not found');
    }

    await this.userModel.deleteOne({ _id: userId }).exec();
  }
}

// Controller
@Controller('api/user')
export class UserController {
  constructor(private userService: UserService) {}

  @Post('info')
  async getUserInfo(@Request() req: any) {
    return await this.userService.getUserInfo(req.user);
  }

  @Public()
  @Get('anonymous')
  async getAnonymousNameList() {
    return await this.userService.getAnonymousNameList();
  }

  @Post('settings')
  async updateUserSettings(@Request() req: any, @Body() body: UpdateUserSettingsDTO) {
    return await this.userService.updateUserSettings(req.user, body);
  }

  @Get('ai-setting')
  async getAiSetting(@Request() req: any) {
    return await this.userService.getAiSetting(req.user);
  }

  @Post('ai-setting')
  async setAiSetting(@Request() req: any, @Body() body: SetAiSettingDto) {
    return await this.userService.setAiSetting(req.user, body);
  }

  @Roles(3)
  @Post('list')
  async listUsers() {
    return await this.userService.listUsers();
  }

  @Roles(3)
  @Put('role/:userId')
  async updateUserRole(
    @Request() req: any,
    @Param('userId') userId: string,
    @Body() body: UpdateUserRoleDTO,
  ) {
    return await this.userService.updateUserRole(req.user, userId, body);
  }

  @Roles(3)
  @Delete(':userId')
  async deleteUser(@Request() req: any, @Param('userId') userId: string) {
    await this.userService.deleteUser(req.user, userId);
    return { ok: true };
  }
}

// Module
@Module({
  imports: [MongooseModule.forFeature([{ name: 'User', schema: UserSchema }])],
  providers: [UserService],
  exports: [UserService],
  controllers: [UserController],
})
export class UsersModule {}
