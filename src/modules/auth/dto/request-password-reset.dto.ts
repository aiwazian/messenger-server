import { IsNotEmpty, IsString, MinLength } from 'class-validator'
import { NormalizeLogin } from '../../../common/decorators/normalize-login.decorator'

export class RequestPasswordResetDto {
	@IsString()
	@NormalizeLogin()
	@IsNotEmpty()
	@MinLength(5)
	login: string
}
