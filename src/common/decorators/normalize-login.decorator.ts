import { Transform, TransformFnParams } from 'class-transformer'
import { normalizeLogin } from '../utils/login.util'

export function NormalizeLogin() {
	return Transform(({ value }: TransformFnParams): unknown => {
		if (typeof value === 'string') {
			return normalizeLogin(value)
		}
		return value
	})
}
