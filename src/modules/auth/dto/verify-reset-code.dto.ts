import { IsNotEmpty, IsString, Length, MinLength } from 'class-validator'
import { Trim } from '../../../common/decorators/trim.decorator'
import { NormalizeLogin } from '../../../common/decorators/normalize-login.decorator'

export class VerifyResetCodeDto {
	@IsString()
	@NormalizeLogin()
	@IsNotEmpty()
	@MinLength(5)
	login: string

	@IsString()
	@Trim()
	@IsNotEmpty()
	@Length(6, 6)
	code: string
}
