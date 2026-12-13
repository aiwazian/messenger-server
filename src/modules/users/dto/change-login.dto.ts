import { IsString, MinLength, MaxLength, Matches } from 'class-validator'
import { NormalizeLogin } from '../../../common/decorators/normalize-login.decorator'

export class ChangeLoginDto {
	@IsString()
	@NormalizeLogin()
	@MinLength(5)
	@MaxLength(64)
	@Matches(/^\S+$/, {
		message: 'login must not contain spaces'
	})
	login: string
}
